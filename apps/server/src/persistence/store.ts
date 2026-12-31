/**
 * The control-plane store for the delegation-and-memory slice.
 *
 * Every statement here is a parameterised `effect/sql` tagged template. There is no ORM
 * and no query builder: the SQL is the SQL, and every value reaches SQLite as a bound
 * parameter rather than as text spliced into a statement (DECISIONS.md §3 "`FIX` —
 * effect/sql replaces Drizzle").
 *
 * **What is and is not checked before runtime.** The result schemas below are real
 * decoders — `SqlSchema.findAll`/`findOne` encode the request and decode each returned
 * row through Effect Schema, so a column that comes back as the wrong type, or JSON that
 * no longer matches the contract, is a typed failure naming the row. What TypeScript
 * does **not** check is the SQL text: a misspelled column or table name, a wrong
 * placeholder count, or a `SELECT` that omits a field the result schema requires are all
 * accepted by the compiler and fail at execution. That is why `store.test.ts`,
 * `migrations.test.ts` and `recovery/reconcile.test.ts` execute every statement in this
 * file against a real SQLite file; the type annotations are not a substitute for that
 * and are not claimed to be.
 *
 * **Transactions.** `sql.withTransaction` holds one connection for the body, so the
 * observation row, the monotonic sequence bump, the follow-up links and the command
 * receipt commit together or not at all. The body is an ordinary Effect and may yield —
 * that is the real difference from the superseded Drizzle arrangement, which needed a
 * synchronous callback. It still performs no harness call, no HTTP request and no
 * filesystem work: SQLite's write lock is held for the duration. Reconciliation obeys
 * the same rule by asking the harness *before* it opens a transaction, never inside one.
 *
 * The failure channel names what a caller can act on:
 *
 * - {@link MutationError} — refused on domain grounds (a receipt conflict, revoked write
 *   authority, or a follow-up address that does not resolve).
 * - {@link DatabaseError} — SQLite or the driver failed.
 * - {@link StoredRowError} — a persisted row no longer matches the contract. A
 *   data-integrity signal, not a bad request.
 */
import {
  eventGroupOf,
  eventLabel,
  type EventGroup,
  type ObservationAssetView,
  type ObservationDimensionView,
  type ObservationOutcomeFilter,
  type TargetObservationRow,
  type TargetObservationsView,
  MAX_TRIAGE_DISMISSALS,
  RecordObservationInput as RecordObservationInputSchema,
  RESULT_CLAIM_KEY_PREFIX,
  TRIAGE_STRIKES_REFUSAL,
  TRIAGE_VALID_DETAIL,
  resultClaimKey,
  triageClaimKey,
  triagePendingDetail,
  type FindingDetailView,
  type FindingObservationView,
  type StoredCitedRequest,
  type TriageCause,
  OBSERVATION_WRITE_FORMAT,
  OUTBOX_RECOVERY_POLICIES,
  Observation,
  ObservationTestCase,
  ImportAssetResult,
  RecordAssetResult,
  RecordObservationResult,
  misplacedNodeRefusal,
  placementLine,
  type MoveObservationResult,
  EndAttemptResult,
  InconclusiveReason,
  IntentKind,
  MARKER_KIND_LABELS,
  MARKER_TEXT_MAX_CHARS,
  MARKERS_ABSENT_UNCITED_REFUSAL,
  MAX_RESULT_DISMISSALS,
  MarkerKind,
  endResultOf,
  endResultProblem,
  resultIsTriaged,
  resultCheckRunningRefusal,
  resultSameEvidenceRefusal,
  resultStrikesRefusal,
  withMarkerIds,
  type AttemptResult,
  type IntentMarker,
  attemptEndNext,
  inconclusiveReasonChoices,
  inconclusiveReasonProblem,
  EndAttemptInput,
  type AttemptVerdict,
  SummaryObservationConditions,
  RejectIntentResult,
  IntentRejection,
  AddIntentResult,
  EndGoalResult,
  GoalEndBasis,
  GoalEndedBy,
  GoalStatus,
  goalIsOpen,
  type GoalEdit,
  WORKER_DEFINITION_ID,
  type GoalAttention,
  NeedsYouKind,
  type IntentStatusCounts,
  IntentClosure,
  IntentPromotion,
  IntentWorker,
  IntentStatus,
  intentStatusWords,
  isDeclinedProposal,
  isSideQuest,
  ModelOptionSelection,
  OpenGoalResult,
  ScopeEffect,
  ScopeEntrySource,
  ScopeKind,
  ScopeLabelState,
  assetIdentityOf,
  FINDING_REACHED_GUIDANCE,
  TRAVERSAL_CONNECTION_GUIDANCE,
  isLoopbackHost,
  loopbackRefusalOf,
  traversalRefusalOf,
  describeScopeState,
  dimensionAddress,
  endsInNumberRefusal,
  isAssetIdentityRefusal,
  isOperationRefusal,
  isScopeValueRefusal,
  normaliseHost,
  normaliseScopeEntry,
  operationIdentityOf,
  dimensionAbout,
  dimensionText as untestedDimensionText,
  isMemberRefusal,
  memberHangsOnHost,
  memberKeyOf,
  surfaceHostKeyOf,
  type MemberIdentity,
  parseDimensionAddress,
  scopeStateOf,
  type RejectIntentInput,
  type AddIntentInput,
  type EndGoalInput,
  type OpenGoalInput,
  type ObservationProvenance,
  type ObservationRecordFormat,
  type OutboxEntry,
  type OutboxRequestType,
  type AssetScopeLabel,
  type HostScopeLabel,
  type ImportAssetInput,
  type RecordAssetInput,
  type RecordedEvent,
  type ScopeEntry,
  type ScopeState,
  type RecordObservationInput,
  ObservationOutcome,
  type AssetIdentity,
  type AssetIdentityRefusal,
  type AssetOperationInput,
  type OperationIdentity,
  type OperationProtocol,
  type LinkedAssetResult,
  type ObservationAssetInput,
  type ObservationAssetLink,
  type ObservationAssetRelation,
  GoalPauseView,
  GoalYoloView,
  PausingAgent,
  type PlannedDisposition,
  type PlannerDecides,
  type PlannerDecision,
  WAITING_DECISIONS,
  rejectedByWords,
  type RoundDisposition,
  type StageCheck,
  type RoundStop,
  type StageKind,
  type RoundStatus,
  type RoundTrigger,
  RoundSteerState,
  STAGE_STOPPED_BY_SERVER,
  SteerNotDeliveredReason,
  builtInCompaction,
  butlerDidNotFinish,
  type GivenConstraint,
  RefusedWorker,
} from "@bit/contracts";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlError, SqlSchema } from "effect/sql";
import { sideQuestKey } from "@bit/prompts";

import * as identifier from "./identifier";
import { migrate } from "./migrations";
import { DatabaseError, asDatabaseError, sqliteLayer } from "./sql";
import {
  makeGoalSettingsOperations,
  type GoalSettingsOperations,
} from "./goalSettingsStore";
import {
  makeAgentSetOperations,
  type AgentSetOperations,
} from "./agentSetStore";
import {
  makeBriefSetOperations,
  type BriefSetOperations,
} from "./briefSetStore";
import {
  makeSkillSetOperations,
  type SkillSetOperations,
} from "./skillSetStore";
import { makeFactOperations, type FactOperations } from "./factStore";
import { makeFindingOperations, type FindingOperations } from "./findingStore";
import {
  makeGoalReadsOperations,
  type GoalReadsOperations,
} from "./goalReadsStore";
import {
  makeSurfaceOperations,
  normalisedPath,
  type SurfaceOperations,
  type TreeChange,
} from "./surfaceStore";
import {
  ConnectionRefused,
  makeContextOperations,
  type ContextOperations,
} from "./contextStore";
import {
  makePermissionOperations,
  type PermissionOperations,
} from "./permissionStore";
import { makeObservationConnections } from "./observationConnections";
import {
  GOAL_ENDED_PROPOSAL_REMARK,
  makeConstraintOperations,
  type ConstraintOperations,
} from "./constraintStore";
import {
  FRUITLESS_WORKERS_MAX,
  NeedsYouColumn,
  type StoredNeedsYou,
  needsYouSql,
} from "./needsYou";
import { INTENT_WORKER_PARKED_SQL } from "./parked";
import {
  DECIDED_ANSWER_MAX,
  DECISION_REASON_MAX,
  type WaitingItem,
  YoloWriteRefused,
  type YoloOperations,
  makeYoloOperations,
  markOverruled,
  plannerDecides,
} from "./yoloStore";
import { UNCHECKED_OBSERVATION_SQL } from "./unchecked";
import { BIT_WORKER_SKILLS } from "../skills/catalogue";
import { makeReportOperations, type ReportOperations } from "./reportStore";
import {
  TRIAGE_HOLD_KIND,
  makeTriageOperations,
  type StoredTriage,
  type TriageOperations,
} from "./triageStore";
import {
  ChainWriteRefused,
  decodeRoundChain,
  encodeRoundChain,
  makeChainOperations,
  type ChainOperations,
  type RoundChain,
  type StoredDraft,
} from "./chainStore";
import {
  RoundStopJson,
  encodeHeldEnd,
  encodeRoundStop,
  encodeStageCheck,
  SafetyStopsJson,
  StageCheckJson,
  holdsEnds,
  roundStopOf,
  type HeldEnd,
} from "./roundFallback";
import {
  ChannelWriteRefused,
  makePlannerChannelOperations,
  type PlannerChannelOperations,
} from "./plannerChannelsStore";
import {
  makeAttemptCheckOperations,
  type AttemptCheckOperations,
} from "./attemptChecks";
import { REFUSED_OBSERVATION_SQL } from "./refused";
import {
  makeWorkerChainOperations,
  type WorkerChainOperations,
} from "./workerChainStore";
import {
  CHAIN_LEFT_OPEN_KINDS,
  ENDED_WITHOUT_ANSWER,
  LEAVE_KINDS,
  LEFT_BY_REFUSAL_SQL,
  RESUME_QUEUED_KIND,
  isInFlight,
  makeGoalLoopOperations,
  type GoalLoopOperations,
  type OperatorPick,
  type StoredWhatChanged,
} from "./goalLoopStore";
import {
  makeGoalSessionOperations,
  type GoalSessionOperations,
} from "./goalSessionStore";
import {
  makeGoalPauseOperations,
  type GoalPauseOperations,
  type GoalPauseRefused,
  type PausedBy,
} from "./goalPauses";
import {
  WindDownEnd,
  makeWindDownOperations,
  type WindDownOperations,
} from "./windDownStore";
import {
  makeCompactionOperations,
  type CompactionOperations,
} from "./compactionStore";
import type { HarnessObservedStatus } from "../recovery/harnessStatus";

export { DatabaseError } from "./sql";
export type { OperatorPick } from "./goalLoopStore";

/**
 * A rejected mutation.
 *
 * - `conflict` — an operation ID was reused with different input. The caller must not
 *   retry it as-is, and we must not write a second row.
 * - `stale` — the write authority presented is no longer current: the attempt has
 *   settled, or its fence has been superseded by recovery. Nothing is written.
 * - `unauthorized` — the authenticated attempt is not registered for the target and
 *   intent it claims.
 * - `invalid` — the submission does not resolve against stored state, e.g. a follow-up
 *   address naming an observation that does not exist or belongs to another intent.
 */
/**
 * A planner close this store will not record (round goaldef; UAT item 5): the mechanical
 * checks on `objective_met` and `ruled_out`. bit cannot judge a goal's free-text criteria,
 * so these are the facts it can check, and each detail says what to do instead.
 *
 * - `no_accepted_finding` — Met on a goal that ends on a finding and has no accepted one.
 * - `close_basis` — the close does not state its basis, or names a finding or an
 *   observation that is not what the close needs.
 * - `open_work` — ruled out while an intent of the goal is open or claimed.
 * - `unsettled_positive` — ruled out while a positive of the goal is not settled.
 *
 * Nothing is written with any of them: the disposition is not recorded and the goal stays
 * open, so the round can record another answer.
 */
export class GoalCloseRefused extends Schema.TaggedError<GoalCloseRefused>()(
  "GoalCloseRefused",
  {
    reason: Schema.Literals([
      "no_accepted_finding",
      "close_basis",
      "open_work",
      "unsettled_positive",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** What a closing disposition names as its basis (`record_round_disposition`'s fields). */
export interface RoundCloseInput {
  readonly findingIds?: readonly string[] | undefined;
  readonly observationIds?: readonly string[] | undefined;
  readonly noFindingReason?: string | undefined;
}

/** An ending criterion as stored: trimmed, and null when blank (round goaldef). */
const criterionOrNull = (value: string | null | undefined): string | null => {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
};

/** Which of a round's two planning agents decides (round yolo1). */
const decidingAgentOf = (planner: RoundCaller): "main" | "fallback" =>
  planner.fallback === true ? "fallback" : "main";

/** How many stopped rounds in a row pause a goal in YOLO mode (round yolo1). */
export const STOPS_BEFORE_PAUSE = 2;

/** What the operator reads of such a pause: what happened, and what they can do. */
const stopsWords = (stop: RoundStop): string =>
  `The last ${String(STOPS_BEFORE_PAUSE)} planner rounds were stopped, the latest because ${stop.by === "filter" ? "a safety filter stopped its agent" : "its agent refused the work"} (“${clippedWords(stop.words, 300)}”). No round got further, so another would end the same way. Reword the goal, or give it another main agent or fallback in its settings, then resume it.`;

const clippedWords = (text: string, most: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= most ? one : `${one.slice(0, most - 1).trimEnd()}…`;
};

/** What waits, by its kind, as a refusal names it. */
const WAITING_KIND_WORDS: Readonly<Record<PlannerDecides, string>> = {
  approval: "a proposed intent",
  side_quest: "a proposed side-quest",
  planner_question: "an open question",
  paused_for_you: "an intent whose workers stopped without a result",
  outcome_unknown: "an intent whose last worker's outcome is unknown",
};

/** One undecided item, as the refusal of a disposition lists it. */
const waitingItemWords = (item: WaitingItem): string =>
  `${item.itemId} (${WAITING_KIND_WORDS[item.kind]}, takes ${WAITING_DECISIONS[item.kind].map((each) => `"${each}"`).join(" or ")}): "${clippedWords(item.question, 160)}"`;

const RejectionJson = Schema.fromJsonString(IntentRejection);
const rejectionOf = (stored: string | null): IntentRejection | undefined =>
  stored === null
    ? undefined
    : Option.getOrUndefined(Schema.decodeUnknownOption(RejectionJson)(stored));

const startUpper = (words: string): string =>
  words.charAt(0).toUpperCase() + words.slice(1);

/** What `decide_waiting` takes (round yolo1). */
export interface DecideWaitingInput {
  readonly operationId: string;
  readonly itemId: string;
  readonly decision: PlannerDecision;
  readonly reason: string;
  /** The answer, with the decision `answer` alone. */
  readonly answer?: string | undefined;
}

/** Which agent of its round a caller is, as a pause names it. */
const agentOf = (caller: RoundCaller | ButlerCaller): PausingAgent =>
  caller._tag === "butler"
    ? "butler"
    : caller.fallback === true
      ? "fallback"
      : "main";

/** An end as it is held until its agent was looked at, with only the basis it named. */
const heldEndOf = (
  disposition: RoundDisposition,
  rationale: string,
  close: RoundCloseInput,
): HeldEnd => ({
  disposition,
  rationale,
  close: {
    ...(close.findingIds === undefined ? {} : { findingIds: close.findingIds }),
    ...(close.observationIds === undefined
      ? {}
      : { observationIds: close.observationIds }),
    ...(close.noFindingReason === undefined
      ? {}
      : { noFindingReason: close.noFindingReason }),
  },
});

/** One thing a round's main agent recorded, for its fallback (round fallback1). */
export type MainAgentRecord =
  | {
      readonly _tag: "intent";
      readonly intentId: string;
      readonly kind: IntentKind;
      readonly status: string;
      readonly question: string;
    }
  | {
      readonly _tag: "draft_closed";
      readonly draftId: string;
      readonly question: string;
      readonly reason: string;
    }
  | {
      readonly _tag: "withdrawn";
      readonly intentId: string;
      readonly question: string;
      readonly reason: string;
    }
  | { readonly _tag: "order"; readonly intentIds: readonly string[] }
  | {
      readonly _tag: "note";
      readonly noteId: string;
      readonly number: number;
      readonly outcome: string;
      readonly reason: string;
    }
  | {
      readonly _tag: "question";
      readonly number: number;
      readonly question: string;
    }
  | {
      readonly _tag: "finding";
      readonly findingId: string;
      readonly revision: number;
    };

/** The fields {@link MainAgentRecord} takes from an event's payload. */
const MainRecordPayload = Schema.fromJsonString(
  Schema.Struct({
    draftId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    question: Schema.optionalKey(Schema.String),
    intentIds: Schema.optionalKey(Schema.Array(Schema.String)),
    number: Schema.optionalKey(Schema.Int),
    outcome: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    revision: Schema.optionalKey(Schema.Int),
  }),
);

const CLOSE_NOT_RECORDED =
  "The disposition was NOT recorded and the goal is still open";

export class MutationError extends Schema.TaggedError<MutationError>()(
  "MutationError",
  {
    reason: Schema.Literals(["conflict", "unauthorized", "invalid", "stale"]),
    detail: Schema.String,
    /**
     * Set when the refusal is "the row you named is not here", so a transport can say so
     * without reading the sentence.
     *
     * `reason` cannot carry this on its own: a missing row and an unparseable value are
     * both `invalid` to every caller that only has to decide between refusing and
     * failing, and splitting the literal would make every exhaustive match on it handle a
     * case it does not care about. The alternative in place before this field was
     * `browserApi.ts` matching on substrings of `detail` — "nothing was removed", "is not
     * an asset of" — which made the HTTP status a property of a sentence's wording, so
     * rewording a message for an operator silently moved a 404 to a 400.
     *
     * Optional rather than defaulted to `false`, so the dozens of refusals that are not
     * about absence say nothing about it.
     */
    absent: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** A persisted row that no longer decodes against the contract. */
export class StoredRowError extends Schema.TaggedError<StoredRowError>()(
  "StoredRowError",
  {
    table: Schema.String,
    rowId: Schema.String,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `${this.table}/${this.rowId} does not match the contract: ${this.detail}`;
  }
}

/**
 * An intent that could not be claimed, and exactly why.
 *
 * Its own error rather than a {@link MutationError}, because a claim has four different
 * refusals that a caller must tell apart and a bare `invalid` or `conflict` would make it
 * parse a sentence to do so. Each reason is one the store established from the row, not
 * one it inferred:
 *
 * - `no_such_intent` — nothing is stored under that id.
 * - `other_target` — the intent belongs to a different target than the caller's.
 * - `not_open` — it is `claimed`, `answered`, `abandoned` or `proposed`. `heldBy` names the
 *   attempt holding it when the status is `claimed`, and is null otherwise.
 * - `goal_not_active` — the intent is open but its goal has ended. Ending a goal blocks
 *   new dispatch under it (the spec's decision 8).
 */
export class ClaimRefused extends Schema.TaggedError<ClaimRefused>()(
  "ClaimRefused",
  {
    reason: Schema.Literals([
      "no_such_intent",
      "other_target",
      "not_open",
      "goal_not_active",
    ]),
    intentId: Schema.String,
    /** The attempt holding the claim, when that is why. Null for every other reason. */
    heldBy: Schema.NullOr(Schema.String),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason} (${this.intentId}): ${this.detail}`;
  }
}

/**
 * An intent a *planner round* may not add, and exactly why.
 *
 * Its own error rather than three more {@link MutationError} reasons, for
 * {@link ClaimRefused}'s reason: each of these is a different correction and a planner
 * told `invalid` would have to read a sentence to work out which. They are also the three
 * refusals that exist **only** on the round path — the host's `addIntent` has no budget,
 * no live-dimension join and no goal-status check — so keeping them apart from
 * `MutationError` keeps "what the round path adds" readable as a type.
 *
 * - `budget_spent` — the round has already added as many intents as its row allows. The
 *   detail says so and says what to do instead, because a planner that reads "refused"
 *   and tries again with a new operation id has learned nothing. **A round whose budget is
 *   spent may still record its disposition**, which is the whole point of telling it.
 * - `duplicate` — another live intent of this goal already declares the same untested
 *   dimension. `duplicateOf` names it and the detail quotes its question, so the planner
 *   can choose a different dimension rather than guess what it collided with.
 * - `goal_ended` — the goal is `met` or `abandoned`. Slice 4 left `checkRoundAuthority`
 *   with four checks and deliberately no goal-status check, because ending a goal
 *   interrupts nothing: a round in flight is work an operator may have reasons to let
 *   finish. What ending a goal stops is **dispatch**, and this is the last dispatch-shaped
 *   gap — adding an intent under a goal nobody wants worked. The detail names the status.
 *
 * Nothing is written on any of the three: all are raised inside the transaction, which
 * rolls back.
 */
export class RoundIntentRefused extends Schema.TaggedError<RoundIntentRefused>()(
  "RoundIntentRefused",
  {
    reason: Schema.Literals(["budget_spent", "duplicate", "goal_ended"]),
    roundId: Schema.String,
    /** The intent this one would duplicate. Null for every other reason. */
    duplicateOf: Schema.NullOr(Schema.String),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason} (${this.roundId}): ${this.detail}`;
  }
}

/**
 * A round's intent whose **kind** was not what it must be (findings loop F5): refused in the
 * add's own transaction, so nothing is written.
 *
 * - `markers` — a finding intent without a present, an absent and a negative-control
 *   marker, or with a blank or over-long one.
 * - `linked_intents` — a finding intent that links no exploration intent, one that is not
 *   an exploration intent of this goal, or one with no observation yet.
 * - `statement` — a fact-check intent with nothing to check.
 * - `fact` — a fact-check intent naming a fact that is not an approved fact of the target
 *   (surface tree ST4).
 */
export class IntentKindRefused extends Schema.TaggedError<IntentKindRefused>()(
  "IntentKindRefused",
  {
    reason: Schema.Literals(["markers", "linked_intents", "statement", "fact"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/**
 * The authenticated caller, as one of three kinds of authority.
 *
 * Every field is derived from the bearer credential the host issued before it created the
 * session, never from anything the model said. A worker cannot name a different intent,
 * attempt or target by asking; a planner round cannot name a different goal; a goal agent
 * cannot name a different target.
 *
 * **A tagged union, not one struct with optional fields** (the spec's decision 2). The
 * three kinds can make genuinely different checks — an attempt is checked against a live
 * attempt row, a round against a live round row, a goal against a goal that has not ended
 * — and a struct carrying `attemptId?` and `roundId?` would let a call site read a field
 * that is absent for the caller it is actually holding and receive `undefined` where it
 * expected an identity. With a tag, every call site has to say which kind of caller it is
 * holding and the compiler is what tells it, which is the only form of this that a
 * reviewer can check by reading types rather than by reading every write.
 *
 * What each kind may write is in {@link callerScopeOf}'s table, in one place, beside the
 * scope string it is attributed under.
 */
export type CallerContext =
  | AttemptCaller
  | RoundCaller
  | ChallengerCaller
  | ButlerCaller
  | EvaluatorCaller
  | WorkerEvaluatorCaller
  | GoalCaller
  | ImporterCaller
  | TriagerCaller
  | ReviewerCaller;

/**
 * A worker attempt: one execution of one intent.
 *
 * `attemptFence` is the write-authority epoch the credential was minted against. It is
 * compared against the attempt's current `write_fence` on every new write, so authority
 * revoked by recovery stays revoked across a restart — unlike the in-memory credential
 * registry, which simply forgets.
 */
export interface AttemptCaller {
  readonly _tag: "attempt";
  readonly callerScope: string;
  readonly targetId: string;
  readonly intentId: string;
  readonly attemptId: string;
  readonly harnessSessionId: string;
  readonly workerId: string;
  readonly attemptFence: number;
}

/**
 * A planner round: one bounded unit of planning work on one goal.
 *
 * `roundFence` is the same mechanism as {@link AttemptCaller.attemptFence} and exists for
 * the same reason (the spec's decision 5, ruling 5 of the slice brief): a round outlives
 * the individual tool calls made under it, and a recovery sweep may supersede one while
 * its credential is still out. There is no `intentId` — a round *creates* intents rather
 * than working one — and no `harnessSessionId`, because a round's credential is minted
 * before its session is prompted and the round row is where the session id is recorded.
 */
export interface RoundCaller {
  readonly _tag: "round";
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly roundFence: number;
  /**
   * The round's **fallback** main agent (round fallback1). It makes the main agent's writes,
   * so it is the same kind of caller; it writes under a scope of its own.
   */
  readonly fallback?: true | undefined;
  /** The round opened in YOLO mode (round yolo1): what its endpoint lists follows it. */
  readonly yolo?: true | undefined;
}

/**
 * A goal agent: the long-horizon, operator-facing conversation about one goal.
 *
 * **No fence, deliberately** (ruling 4 of the slice brief, the spec's decision 4). A
 * fence defends against one thing: a credential minted before a restart being replayed
 * afterwards. Grants live only in `mcp/credentials.ts`'s in-memory map, so a goal
 * credential cannot survive a restart to be replayed — the process that could have
 * resolved it is gone. What stops a goal credential is the goal's own ending: an ended
 * goal refuses every write under it, and that is a column. This absence is recorded here
 * because it is the kind of thing a later reader would otherwise take for an oversight
 * and "fix" by adding a column nothing can use.
 */
/**
 * One challenger stage of a planner round (goal-loop slice 4a): its own credential, minted
 * for the stage and revoked when the stage ends. It may save drafts and suggestions in its
 * round, as its stage, while both the round and the stage are running; it can create no
 * intent and stop nothing.
 */
export interface ChallengerCaller {
  readonly _tag: "challenger";
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  /** Its place in the chain, from 1. */
  readonly stage: number;
  /** The round's fence when the stage began; a superseded round refuses its writes. */
  readonly roundFence: number;
}

/**
 * The butler stage of a planner round (surface tree ST3b-1): its own credential, minted for
 * the stage and revoked when the stage ends. It may steer and stop a running worker attempt
 * of its goal, resolve a note its round took and ask the operator a question, while its
 * round is running under the fence it was minted against; it can create no intent, save no
 * draft and record no disposition.
 *
 * It carries the same fields as a {@link RoundCaller} on purpose: the steer, stop and
 * channel writes it makes are the ones the main agent made before this role existed, and
 * they check a round, not a stage. What differs is the tag — which endpoint admits the
 * credential — and the scope its receipts and events are filed under.
 */
export interface ButlerCaller {
  readonly _tag: "butler";
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  /** The round's fence when the stage began; a superseded round refuses its writes. */
  readonly roundFence: number;
  /** The round opened in YOLO mode (round yolo1), as {@link RoundCaller.yolo} says it. */
  readonly yolo?: true | undefined;
}

export interface GoalCaller {
  readonly _tag: "goal";
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  /**
   * The goal-agent session this credential was minted for (goal-loop slice 6a). A goal has
   * several; each holds its own grant, so ending one revokes its grant alone, and every
   * note, steer, worker message and stop request records the session that sent it — through
   * this, and through the caller scope it is part of.
   */
  readonly goalSessionId: string;
}

/**
 * The scope importer: one session reading one target's program pages (D13).
 *
 * **It is a caller kind rather than a flag on an existing one, and that is the whole of
 * why its three tools are unreachable from anywhere else.** `mcp/server.ts`'s auth
 * middleware is parameterised on `CallerContext["_tag"]`, so a fourth tag buys a fourth
 * endpoint that refuses the other three kinds *before protocol dispatch* — and refuses
 * this kind at theirs. A worker, a planner or a goal agent that somehow learned the
 * importer's URL still presents a credential of the wrong kind and gets the same `401` an
 * unknown token gets. The anti-goal this satisfies is the one about an agent widening the
 * scope it is judged against, and the design is explicit that the difference is structural
 * rather than a matter of intent.
 *
 * **No fence, and the reason is {@link GoalCaller}'s rather than an oversight.** A fence
 * defends against a credential minted before a restart being replayed after it. Grants
 * live only in `mcp/credentials.ts`'s in-memory map, so an importer credential cannot
 * survive a restart to be replayed. There is nothing durable for it to be fenced against
 * either: an import is not a row. What it writes is rows — entries and assets — and those
 * are the durable record.
 *
 * **It has no goal, no intent and no attempt, because none of those exist yet.** That is
 * the fact D14 is built on: the importer runs at target creation, so `store.recordAsset`
 * and `asset_discoveries` are unreachable to it, and `importAsset` is the write it has
 * instead.
 */
export interface ImporterCaller {
  readonly _tag: "importer";
  readonly callerScope: string;
  readonly targetId: string;
  readonly importId: string;
}

/**
 * One run of the triager on one positive claim (findings loop F4).
 *
 * A caller kind of its own, for {@link ImporterCaller}'s reason: the endpoint that serves
 * `submit_verdict` refuses every other kind before protocol dispatch, and a triager's
 * credential opens no other endpoint — so the session that judges a worker's evidence can
 * write nothing but its one verdict, and no worker can reach the tool that would accept its
 * own claim.
 *
 * No fence: the credential lives in this process's memory and is revoked when the run's
 * scope closes, and a verdict is taken only while its run is the claim's open one
 * (`triage_runs.ended_at IS NULL`), which is the durable half.
 */
export interface TriagerCaller {
  readonly _tag: "triager";
  readonly callerScope: string;
  readonly targetId: string;
  readonly triageId: string;
  readonly runId: string;
}

/**
 * One run of the report reviewer on one report (findings loop F6b-1): its credential opens
 * only the reviewer's endpoint — `read_finding` and `submit_verdict` — and a verdict is
 * taken only while that run is open (`report_runs.ended_at IS NULL`). No fence, as the
 * triager's: revoked when the run's scope closes.
 */
export interface ReviewerCaller {
  readonly _tag: "reviewer";
  readonly callerScope: string;
  readonly targetId: string;
  readonly reportId: string;
  readonly runId: string;
}

/**
 * One run of the main agent evaluator in a planner round (round fallback1): its credential
 * opens only the evaluator's endpoint, and its one write is the check of the stage it was
 * given ({@link ObservationStore.judgePlanningAgent}), taken while its round runs, under the
 * round's fence and once. The agent it judges is refused there, so none judges itself.
 */
export interface EvaluatorCaller {
  readonly _tag: "evaluator";
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  /** The stage whose run it looks at: the main agent's or its fallback's. */
  readonly judges: number;
  /**
   * The first part of that run its message had no room for, or null when it had all of it.
   * The answer "not refused" is taken only once the rest was read.
   */
  readonly unreadFrom: number | null;
  readonly roundFence: number;
}

/**
 * One run of the worker evaluator on one attempt (round workerfb1): its credential opens only
 * that evaluator's endpoint, and its one write is what it found of that attempt
 * ({@link ObservationStore.judgeWorker}), once, while its run is open.
 */
export interface WorkerEvaluatorCaller {
  readonly _tag: "worker_evaluator";
  readonly callerScope: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly runId: string;
  /** As {@link EvaluatorCaller.unreadFrom}, of the attempt's transcript. */
  readonly unreadFrom: number | null;
}

/** An {@link AttemptCaller} before its scope is derived. What a credential is minted from. */
export type AttemptBinding = Omit<AttemptCaller, "callerScope">;
/** A {@link RoundCaller} before its scope is derived. */
export type RoundBinding = Omit<RoundCaller, "callerScope">;
export type ChallengerBinding = Omit<ChallengerCaller, "callerScope">;
/** A {@link ButlerCaller} before its scope is derived. */
export type ButlerBinding = Omit<ButlerCaller, "callerScope">;
/** An {@link EvaluatorCaller} before its scope is derived. */
export type EvaluatorBinding = Omit<EvaluatorCaller, "callerScope">;
/** A {@link WorkerEvaluatorCaller} before its scope is derived. */
export type WorkerEvaluatorBinding = Omit<WorkerEvaluatorCaller, "callerScope">;
/** A {@link GoalCaller} before its scope is derived. */
export type GoalBinding = Omit<GoalCaller, "callerScope">;
/** An {@link ImporterCaller} before its scope is derived. */
export type ImporterBinding = Omit<ImporterCaller, "callerScope">;
/** A {@link TriagerCaller} before its scope is derived. */
export type TriagerBinding = Omit<TriagerCaller, "callerScope">;
/** A {@link ReviewerCaller} before its scope is derived. */
export type ReviewerBinding = Omit<ReviewerCaller, "callerScope">;

/**
 * What a credential may be minted against: one binding per caller tag.
 *
 * `callerScope` is absent from all three on purpose. It is **derived** from the binding by
 * {@link callerScopeOf} rather than passed in, so there is no call site that can mint a
 * credential whose scope disagrees with the identity it carries — which would be a
 * credential whose receipts and events are filed under somebody else's name.
 */
export type CallerBinding =
  | AttemptBinding
  | RoundBinding
  | ChallengerBinding
  | ButlerBinding
  | EvaluatorBinding
  | WorkerEvaluatorBinding
  | GoalBinding
  | ImporterBinding
  | TriagerBinding
  | ReviewerBinding;

/** Just enough of a caller to name its scope. See {@link callerScopeOf}. */
export type CallerIdentity =
  | {
      readonly _tag: "attempt";
      readonly targetId: string;
      readonly attemptId: string;
    }
  | {
      readonly _tag: "round";
      readonly targetId: string;
      readonly roundId: string;
      readonly fallback?: true | undefined;
    }
  | {
      readonly _tag: "challenger";
      readonly targetId: string;
      readonly roundId: string;
      readonly stage: number;
    }
  | {
      readonly _tag: "butler";
      readonly targetId: string;
      readonly roundId: string;
    }
  | {
      readonly _tag: "evaluator";
      readonly targetId: string;
      readonly roundId: string;
      readonly judges: number;
    }
  | {
      readonly _tag: "worker_evaluator";
      readonly targetId: string;
      readonly runId: string;
    }
  | {
      readonly _tag: "goal";
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId: string;
    }
  | {
      readonly _tag: "importer";
      readonly targetId: string;
      readonly importId: string;
    }
  | {
      readonly _tag: "triager";
      readonly targetId: string;
      readonly runId: string;
    }
  | {
      readonly _tag: "reviewer";
      readonly targetId: string;
      readonly runId: string;
    };

/**
 * The host's own authority, for a mutation no agent makes.
 *
 * `openGoal`, `endGoal`, `rejectIntent`, `openRound` and the operator's own `addIntent`
 * take this — the smaller thing that is still true, which target and whose receipts —
 * supplied by the process that owns the registry and never by a payload.
 *
 * **It is not the planner's path and never was a placeholder for it.** A planner round
 * presents a {@link RoundCaller} to {@link addRoundIntent}, which is where decision 10's
 * budget and duplicate rules live; a goal agent presents a {@link GoalCaller} to
 * `recordRoundSteer` (and, until 2026-11-07, `endGoalAsAgent`). What remains host-authorised is the work the
 * *operator* does — creating a goal, abandoning an intent, opening a round from the browser
 * — and that is a different claim rather than an unfinished one. An earlier version of this
 * comment said `add_intent` (the creation tool's name until findings loop F5) would take a
 * round caller "in slice 7"; it does.
 */
export interface HostContext {
  readonly callerScope: string;
  readonly targetId: string;
}

/**
 * The five caller scopes, and what each may write.
 *
 * A caller scope namespaces command receipts and attributes events, so two callers cannot
 * collide on or address each other's operation ids. There are exactly five shapes, and
 * this is the one place they are defined (the spec's decision 3; ruling 2 of the slice
 * brief, which blesses the operator scope as the fourth rather than renaming it):
 *
 * | Scope                        | Caller          | May write                                        |
 * | ---------------------------- | --------------- | ------------------------------------------------ |
 * | `<targetId>/<attemptId>`     | a worker attempt | `record_observation`, `record_asset`             |
 * | `<targetId>/round/<roundId>` | a planner round  | its intents (the three `create_…_intent` tools), and a round disposition |
 * | `<targetId>/round/<roundId>/fallback` | its fallback main agent | the same |
 * | `<targetId>/evaluator/<roundId>/<stage>` | the evaluator of that stage's run | what it found of it |
 * | `<targetId>/worker-evaluator/<runId>` | one run of the worker evaluator | what it found of its attempt |
 * | `<targetId>/butler/<roundId>` | a round's butler stage | steers and stops of running attempts, note resolutions, questions |
 * | `<targetId>/goal/<goalId>`   | a goal agent     | a round steer, and the goal's own ending         |
 * | `<targetId>/import/<importId>` | the scope importer | scope entries, and imported assets           |
 * | `<targetId>/operator`        | the host, acting for the operator | goals, intents, claims, abandonments |
 *
 * **The importer's row is the odd one and is worth reading twice.** Its two writes —
 * `addScopeEntry` and `importAsset` — take a {@link HostContext} rather than a
 * {@link CallerContext}, so there is no credential path into either and the store does not
 * check an importer's authority at all. What the scope is for, then, is the *receipt and
 * event namespace*: an entry the importer wrote and an entry the operator typed in the
 * Scope tab are both `source`-stamped rows, and `events.caller_scope` is the only thing
 * that says which hand wrote one. Filing the importer under the operator's own scope would
 * have been simpler and would have made those two indistinguishable in the log — which is
 * the fact D13's review step depends on.
 *
 * The right-hand column is what the **store** enforces through the authority paths, not a
 * description of a tool list: a credential of the wrong kind is refused by
 * `recordObservation` and by `recordRoundDisposition` whatever tools its session happens
 * to have been registered with. The tool lists are the second half of the same boundary
 * and are per-directory (the spec's decision 5, demonstrated in DECISIONS.md §24.2).
 *
 * **The column is the present tense and is kept that way deliberately.** It read "nothing
 * yet; steer, wake and `end_goal` in slice 9" for two slices after slice 9 shipped, so the
 * canonical reference for what each kind of caller may write said a goal agent may write
 * nothing while `recordRoundSteer` and `endGoalAsAgent` were taking goal callers. A
 * forward reference in this table is a statement about current capability to anybody
 * reading it, and on an authority boundary that is the one comment that most needs to be
 * right — so what a later slice *will* add belongs in the spec, not here.
 *
 * A **wake** is not in the goal row, and the absence is the honest one: `wake_planner`
 * opens a round through `openRound`, which takes the host's context, so nothing is written
 * under the agent's own scope by it. What the goal agent writes is the two above.
 *
 * **Why the five cannot collide.** The last four are namespaced by a reserved segment,
 * and an attempt scope is two segments. A collision would need an attempt id spelled
 * `round/…`, `goal/…`, `import/…` or `operator`, and every id in a scope is minted by
 * `identifier.ts` as `<prefix>_<26 chars>` — never operator-supplied, never
 * model-supplied, and never containing a `/`. The prefixes are chosen against this list:
 * `newRoundId` is `rnd` and `newImportId` is `imp` precisely so that no minted id spells
 * the segment that namespaces it. `store.test.ts` asserts that over constructed scopes
 * rather than by inspection of this comment.
 *
 * It takes the **identifying** fields only, not a whole {@link CallerBinding}: a scope is
 * a target and one id, and a function that demanded a fence in order to build a string
 * would make every caller that needs a scope on its own invent one. Every binding is
 * assignable to it.
 */
export const callerScopeOf = (binding: CallerIdentity): string => {
  switch (binding._tag) {
    case "attempt":
      return `${binding.targetId}/${binding.attemptId}`;
    case "round":
      // The fallback main agent's own, under the round's (round fallback1): its operation
      // ids cannot meet the main agent's, and `roundIdFromScope` still reads the round.
      return `${binding.targetId}/round/${binding.roundId}${binding.fallback === true ? FALLBACK_SCOPE_SUFFIX : ""}`;
    case "challenger":
      // Its own segment, not `/round/`: `roundIdFromScope` must never read a stage's scope
      // as the round's own, which would credit a challenger's writes to the main agent.
      return `${binding.targetId}/challenger/${binding.roundId}/${String(binding.stage)}`;
    case "butler":
      // Its own segment for the challenger's reason (surface tree ST3b-1): a butler's steer
      // or stop is never read as the main agent's own write, and its operation ids cannot
      // meet the main agent's. One per round, so the round id names it.
      return `${binding.targetId}/butler/${binding.roundId}`;
    case "evaluator":
      return `${binding.targetId}/evaluator/${binding.roundId}/${String(binding.judges)}`;
    case "worker_evaluator":
      return `${binding.targetId}/worker-evaluator/${binding.runId}`;
    case "goal":
      // The session after the goal (slice 6a): `goalIdFromScope` still reads the goal, and
      // `goalSessionIdFromScope` the session. A scope written before 0011 has no session.
      return `${binding.targetId}/goal/${binding.goalId}/${binding.goalSessionId}`;
    case "importer":
      return `${binding.targetId}/import/${binding.importId}`;
    case "triager":
      // One run of the triager on one claim (findings loop F4): its own reserved segment.
      return `${binding.targetId}/triage/${binding.runId}`;
    case "reviewer":
      // One run of the report reviewer on one report (findings loop F6b-1).
      return `${binding.targetId}/review/${binding.runId}`;
  }
};

/** The reserved segment a round's caller scope is namespaced by. */
const ROUND_SCOPE_SEGMENT = "/round/";
/** What a fallback main agent's scope adds to its round's. */
const FALLBACK_SCOPE_SUFFIX = "/fallback";

/**
 * Reads the round out of a caller scope, or `undefined` when it is not a round's.
 *
 * {@link callerScopeOf}'s inverse, and it lives beside it so the format has one home. The
 * caller behind an event is the only thing that says a record was written *by a planner
 * round* — `events.caller_scope` is the column, and the payload of an `intent.added` says
 * nothing about who added it — so a planner chat that wants to show a round's own writes
 * under that round's heading has to read it from here. `run/liveTranscript.ts` is the
 * caller.
 *
 * It takes the whole scope rather than a target and a scope, and does not check the target
 * prefix. The reserved segment plus `identifier.ts`'s id alphabet is what makes the match
 * unambiguous — no minted id contains a `/` — and a reader that already has the event
 * knows its target from the row.
 */
export const roundIdFromScope = (
  callerScope: string | null,
): string | undefined => {
  if (callerScope === null) return undefined;
  const at = callerScope.indexOf(ROUND_SCOPE_SEGMENT);
  if (at < 0) return undefined;
  const roundId = callerScope
    .slice(at + ROUND_SCOPE_SEGMENT.length)
    .split("/", 1)[0];
  return roundId === undefined || roundId === "" ? undefined : roundId;
};

/** The reserved segment a goal agent's caller scope is namespaced by. */
const GOAL_SCOPE_SEGMENT = "/goal/";

/**
 * Reads the goal out of a caller scope, or `undefined` when it is not a goal agent's.
 *
 * {@link roundIdFromScope}'s sibling, here for the same reason and with the same one
 * caller: `run/liveTranscript.ts` needs to know which items belong to a goal's
 * **conversation**, and the only thing that says a record was written by the goal agent is
 * `events.caller_scope`. A `goal.ended` says nothing in its payload about whether an
 * operator, a planner round or the goal agent wrote it beyond `endedBy`, and
 * `plan.round.steered`'s subject is the round.
 *
 * It is **not** "which goal is this event about". An `intent.added` is about a goal and is
 * not part of the conversation; a filter that read the goal out of a payload would put
 * every write under the goal chat and show it twice on one page.
 */
export const goalIdFromScope = (
  callerScope: string | null,
): string | undefined => {
  if (callerScope === null) return undefined;
  const at = callerScope.indexOf(GOAL_SCOPE_SEGMENT);
  if (at < 0) return undefined;
  const goalId = callerScope
    .slice(at + GOAL_SCOPE_SEGMENT.length)
    .split("/", 1)[0];
  return goalId === undefined || goalId === "" ? undefined : goalId;
};

/**
 * Reads the goal-agent session out of a goal agent's caller scope (goal-loop slice 6a), or
 * `undefined` when it is not a goal agent's or was written before sessions had ids (0011):
 * those came from the goal's one session, whose id is the goal's own.
 */
export const goalSessionIdFromScope = (
  callerScope: string | null,
): string | undefined => {
  if (callerScope === null) return undefined;
  const at = callerScope.indexOf(GOAL_SCOPE_SEGMENT);
  if (at < 0) return undefined;
  const [goalId, sessionId] = callerScope
    .slice(at + GOAL_SCOPE_SEGMENT.length)
    .split("/", 2);
  if (goalId === undefined || goalId === "") return undefined;
  return sessionId === undefined || sessionId === "" ? goalId : sessionId;
};

/** The reserved segment the scope importer's caller scope is namespaced by. */
const IMPORT_SCOPE_SEGMENT = "/import/";

/**
 * Reads the import out of a caller scope, or `undefined` when it is not the importer's.
 *
 * {@link goalIdFromScope}'s sibling, with the same one caller and the same narrowness: it
 * says "the scope importer wrote this under this import", which is what places a
 * `scope.entry.added` or `asset.imported` in that import's conversation. An entry the
 * operator typed carries `<targetId>/operator` and yields nothing, so the Scope tab's own
 * writes never land in an importer's chat.
 */
export const importIdFromScope = (
  callerScope: string | null,
): string | undefined => {
  if (callerScope === null) return undefined;
  const at = callerScope.indexOf(IMPORT_SCOPE_SEGMENT);
  if (at < 0) return undefined;
  const importId = callerScope.slice(at + IMPORT_SCOPE_SEGMENT.length);
  return importId === "" ? undefined : importId;
};

/**
 * How a caller is named in a refusal it reads.
 *
 * Says the kind first and the identity second, because the kind is the correctable part:
 * a planner round told "you are a planner round and this is a worker's write" knows what
 * to do, where a bare id tells it only that something did not match.
 */
export const describeCaller = (caller: CallerContext): string => {
  switch (caller._tag) {
    case "attempt":
      return `attempt ${caller.attemptId} (a worker)`;
    case "round":
      return `round ${caller.roundId} (a planner round on goal ${caller.goalId})`;
    case "challenger":
      return `stage ${String(caller.stage)} of round ${caller.roundId} (a challenger on goal ${caller.goalId})`;
    case "butler":
      return `the butler stage of round ${caller.roundId} (housekeeping on goal ${caller.goalId})`;
    case "evaluator":
      return `the evaluator of stage ${String(caller.judges)} of round ${caller.roundId}`;
    case "worker_evaluator":
      return `the evaluator of attempt ${caller.attemptId}`;
    case "goal":
      return `the goal agent for goal ${caller.goalId}`;
    case "importer":
      return `the scope importer for import ${caller.importId}`;
    case "triager":
      return `the triager's run ${caller.runId} on claim ${caller.triageId}`;
    case "reviewer":
      return `the report reviewer's run ${caller.runId} on report ${caller.reportId}`;
  }
};

/**
 * What the store established about a caller's authority, by kind.
 *
 * Deliberately not the rows the checks read. A handler asking "is this credential still
 * good?" wants the identity it may act under, and handing it a row would invite it to
 * read a column the authority model does not promise.
 */
export type CallerAuthority =
  | {
      readonly _tag: "attempt";
      readonly attemptId: string;
      readonly intentId: string;
      readonly targetId: string;
      /** The attempt's current `write_fence`, which equals the credential's. */
      readonly fence: number;
    }
  | {
      readonly _tag: "round";
      readonly roundId: string;
      readonly goalId: string;
      readonly targetId: string;
      /** The round's current `write_fence`, which equals the credential's. */
      readonly fence: number;
    }
  | {
      readonly _tag: "goal";
      readonly goalId: string;
      readonly targetId: string;
    };

/**
 * Who a mutation the operator makes through the browser is recorded as.
 *
 * The fourth of the four scopes in {@link callerScopeOf}'s table, and the only one with
 * no credential behind it: it is the host's own authority, supplied by the process that
 * owns the session guard and never read from a payload. It is therefore built by its own
 * function rather than from a {@link CallerBinding} — there is no binding to build, which
 * is precisely what distinguishes it from the other three.
 *
 * One definition, because the browser API and the run supervisor both act as the operator
 * and a second spelling of the string is a receipt key that stops matching.
 */
export const operatorScope = (targetId: string): string =>
  `${targetId}/operator`;

/**
 * The definition a chain worker (`IntentWorker`, as stored JSON) runs as, or bit's built-in
 * `worker` when there is none or it does not read (goal-loop slice 5b, fix 1).
 */
export const definitionOfWorker = (json: string | null): string => {
  if (json === null) return WORKER_DEFINITION_ID;
  try {
    const parsed: unknown = JSON.parse(json);
    const id =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { definitionId?: unknown }).definitionId
        : undefined;
    return typeof id === "string" && id !== "" ? id : WORKER_DEFINITION_ID;
  } catch {
    return WORKER_DEFINITION_ID;
  }
};

const decodeAttemptWorker = Schema.decodeUnknownOption(
  Schema.fromJsonString(IntentWorker),
);

/**
 * A chain worker as an attempt of it was started: a default worker follows the goal's
 * settings until it starts, and an attempt keeps what it started with. Any other worker, or
 * an attempt that recorded none, is as the chain has it.
 */
export const workerAsStarted = (
  worker: IntentWorker,
  attempt: Pick<AttemptRow, "worker">,
): IntentWorker => {
  if (worker.from !== "default") return worker;
  const started = Option.getOrUndefined(decodeAttemptWorker(attempt.worker));
  return started === undefined
    ? worker
    : {
        ...worker,
        pill: started.pill,
        definitionId:
          worker.followsDefault === true
            ? started.definitionId
            : worker.definitionId,
      };
};

export interface SeedInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly goal: string;
  readonly intentId: string;
  readonly question: string;
  readonly attemptId: string;
  readonly workerId: string;
  /**
   * Which configured harness ran this, from `harness/identity.ts`.
   *
   * An attempt is **pinned** to its instance the moment it starts: nothing updates this
   * column, and moving work to another harness means opening a replacement attempt rather
   * than retargeting this one. `null` only for a row written before instances existed;
   * see migration `0014_attempt_harness_instance` on why there is no backfill.
   */
  readonly harnessInstanceId: string | null;
  /**
   * Which provider and model ran, inside that instance.
   *
   * Still the *model's* provenance and not the harness's — `openai` / `gpt-5.6-sol`, or
   * `anthropic` / `claude-sonnet-5` — which is why it does not identify the harness and
   * {@link harnessInstanceId} is a separate column.
   */
  readonly providerId: string;
  readonly modelId: string;
  /**
   * What was chosen *of* that model, as the run actually carried it.
   *
   * The dispatched selections — already resolved against the model's descriptors by the
   * caller — and never what a picker displayed: a descriptor's default is shown and
   * deliberately not sent, so a row claiming one would be answering a question nobody
   * asked. `null` is both "the operator set nothing" and, on a row older than migration
   * `0015_attempt_model_options`, "this was not recorded"; the two are indistinguishable
   * and saying so is better than inventing an empty list for either.
   *
   * An empty array is stored as `null` for the same reason it is omitted on the wire.
   */
  readonly modelOptions: readonly ModelOptionSelection[] | null;
  readonly harnessSessionId: string | null;
  /**
   * Its place in the intent's worker chain (goal-loop slice 5a): the chain run, the worker's
   * index (0-based) and the worker it runs as (`IntentWorker`, JSON). Absent outside a chain.
   */
  readonly chain?:
    | {
        readonly run: number;
        readonly index: number;
        readonly worker: string;
        /** The stopped or uncertain attempt this one resumes (Resume in another worker…). */
        readonly resumedFrom: string | null;
      }
    | undefined;
  /**
   * The worker definition it runs as (goal-loop slice 5b, fix 1): the one whose opening it
   * is sent. Absent: the chain worker's, else bit's `worker`.
   */
  readonly definitionId?: string | undefined;
  /** The goal loop started it by itself (goal-loop slice 6c, automatic dispatch). */
  readonly startedAutomatically?: boolean | undefined;
  /**
   * The attempt's own working folder, `<workspace>/attempts/<attempt-id>/` (goal port W1,
   * migration 0018); absent for a target without a folder of its own, which runs in the
   * server's workspace root as before.
   */
  readonly folder?: string | undefined;
  /**
   * What the operator picked by hand on Run — instance, model, options — over the chain
   * worker's pill (bug-forge B fix 1): recorded on `attempt.started`, so an intent the pause
   * held resumes on the same pick. Absent when nobody picked anything.
   */
  readonly operatorPick?: OperatorPick | undefined;
  /**
   * The attempt whose harness session this one reopens (bug-forge C4): `harnessSessionId`
   * and `folder` are then that attempt's. The schema refuses a second running attempt on one
   * session id (0029).
   */
  readonly continuesAttemptId?: string | undefined;
  /** Why a reopen this start tried fell back to a fresh session (bug-forge C4). */
  readonly reopenRefused?: string | undefined;
  /**
   * The facts revision its system prompt was rendered from (findings loop F2): the target's
   * current one, or — for an attempt that resumes another — that attempt's. Stamped on the
   * row and copied onto every observation it records. Absent: none recorded.
   */
  readonly factsRevision?: number | undefined;
  /**
   * The constraints its system prompt was built with, and the target's constraint revision
   * they were read at (surface tree ST3b-2). Copied onto `attempt_constraints` and stamped
   * on the row in the transaction that inserts it. Absent: none recorded.
   */
  readonly constraints?: AttemptConstraintsInput | undefined;
}

/** The constraints a new attempt's system prompt holds ({@link SeedInput.constraints}). */
export interface AttemptConstraintsInput {
  readonly revision: number;
  readonly constraints: readonly GivenConstraint[];
}

/**
 * What opening a replacement attempt needs.
 *
 * Deliberately not {@link SeedInput}: a replacement is opened under the goal and intent
 * the abandoned attempt already belonged to, so there is no goal description and no
 * question to re-declare here. `targetId` and `intentId` are the caller's claim about
 * which slice it is replacing, and they are checked against the predecessor's own
 * columns rather than trusted.
 */
export interface ReplacementInput {
  readonly replacesAttemptId: string;
  readonly targetId: string;
  readonly intentId: string;
  readonly attemptId: string;
  readonly workerId: string;
  /** See {@link SeedInput.harnessInstanceId}. A replacement may run on another instance. */
  readonly harnessInstanceId: string | null;
  readonly providerId: string;
  readonly modelId: string;
  /**
   * See {@link SeedInput.modelOptions}. A replacement carries its own.
   *
   * Not copied from the predecessor: a replacement is a new attempt that may run on
   * another instance, another model, and at another depth, so inheriting the abandoned
   * attempt's choices would record something nobody chose.
   */
  readonly modelOptions: readonly ModelOptionSelection[] | null;
  readonly harnessSessionId: string | null;
  /** The definition it runs as; absent: the predecessor's (slice 5b, fix 1). */
  readonly definitionId?: string | undefined;
  /** Its own working folder (goal port W1), as {@link SeedInput.folder}. */
  readonly folder?: string | undefined;
  /** As {@link SeedInput.factsRevision}: a replacement keeps its predecessor's premises. */
  readonly factsRevision?: number | undefined;
  /** As {@link SeedInput.constraints}: what its own system prompt was built with. */
  readonly constraints?: AttemptConstraintsInput | undefined;
}

/**
 * Execution status of an attempt, as persisted.
 *
 * This says whether *execution* finished and how. It is never a statement about what a
 * test established or whether anything is a vulnerability (DECISIONS.md §15, "three
 * independent answers").
 */
export type AttemptExecutionStatus =
  "running" | "succeeded" | "failed" | "interrupted" | "uncertain";

/** The statuses an attempt can be settled or reconciled into. */
export type AttemptTerminalStatus = Exclude<AttemptExecutionStatus, "running">;

/**
 * Statuses nothing may move an attempt out of.
 *
 * `uncertain` is deliberately absent. It is terminal for *authority* — the fence is
 * bumped and no further write is accepted under the old credential — but it is an
 * admission that we do not know the outcome, so a later reconciliation that gets a
 * definite answer is allowed to refine it. Refining "we could not tell" into "it
 * failed" is new knowledge; overwriting "it succeeded" would be regression.
 */
/** Why a note still waiting is closed when its goal ends (ST3c, item 16): what Overview shows. */
export const GOAL_ENDED_NOTE_REASON = "The goal ended before it was acted on.";

export const FINAL_ATTEMPT_STATUSES = [
  "succeeded",
  "failed",
  "interrupted",
] as const satisfies readonly AttemptTerminalStatus[];

export const isFinalAttemptStatus = (status: string): boolean =>
  (FINAL_ATTEMPT_STATUSES as readonly string[]).includes(status);

/**
 * What reconciliation did about one attempt, recorded durably.
 *
 * - `still_running` — the harness says the session is live. Nothing changed, and the
 *   attempt keeps its authority.
 * - `settled` — the harness gave a definite terminal answer and the attempt now matches
 *   it. Its authority is revoked.
 * - `uncertain` — the harness could not be asked, or does not know the session. We do
 *   **not** know whether external effects occurred. Authority is revoked anyway.
 * - `refined` — a previously `uncertain` attempt got a definite answer.
 * - `already_final` — the attempt was already final. The harness's answer is recorded;
 *   the attempt is untouched.
 * - `unresumable` — the harness reports the session live, but this attempt's authority
 *   was already revoked. It cannot write and must not be resumed; replacement work
 *   needs a new attempt identity.
 */
export type RecoveryDisposition =
  | "still_running"
  | "settled"
  | "uncertain"
  | "refined"
  | "already_final"
  | "unresumable";

export interface IntentRow {
  readonly intentId: string;
  readonly question: string;
  readonly targetId: string;
  readonly goal: string;
}

/**
 * One goal as the store reads it: the row, and how much hangs under it.
 *
 * Deliberately not the contract's `GoalView`. The store describes what the file holds and
 * the contract describes a screen; they are allowed to diverge, and the browser API maps
 * one to the other field by field so that a divergence is a compile error rather than a
 * silently missing value. Today they happen to carry the same fields.
 *
 * `status` is decoded through the contract's vocabulary, so a row holding anything else
 * is a {@link StoredRowError} naming it rather than a string the rest of the program has
 * to distrust. The three ending fields are null together, while the goal is open.
 */
export interface StoredGoal {
  readonly goalId: string;
  readonly targetId: string;
  /** The goal itself: two or three sentences. */
  readonly title: string;
  /** "Ends on a finding" (round goaldef, migration 0062): false is a knowledge goal. */
  readonly endsOnFinding: boolean;
  /** When to end it as a confident positive; null when none is set. */
  readonly positiveCriterion: string | null;
  /** When to end it as a confident negative; null when none is set. */
  readonly negativeCriterion: string | null;
  /** What its planner's close rests on (round goaldef); null for every other ending. */
  readonly endBasis: GoalEndBasis | null;
  /** Its YOLO mode while that is on (round yolo1); null while it is off or the goal is over. */
  readonly yolo: GoalYoloView | null;
  readonly status: GoalStatus;
  readonly createdAt: number;
  /** When the operator first started it; null for a goal that has never run (bug-forge 5). */
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly endedBy: GoalEndedBy | null;
  readonly endReason: string | null;
  readonly intentCount: number;
  readonly attemptCount: number;
  readonly observationCount: number;
  /** The goal's intents by status. */
  readonly intentStatus: IntentStatusCounts;
  readonly pinned: boolean;
  /** See {@link goalAttention}: derived here, read everywhere else. */
  readonly attention: GoalAttention;
  /** What the count is made of, one entry per thing to decide, longest wait first. */
  readonly needsYou: readonly StoredNeedsYou[];
  /**
   * Of the goal's `rejected` intents, those the operator declined while they were proposed
   * (F8b fix 2, RV2-N3): the Goals list says "declined" for them, as the Intents tab does.
   */
  readonly proposalsDeclined: number;
  /**
   * Open intents whose newest attempt ended `uncertain` (bug-forge C1 fix 1, M1): nothing
   * has superseded an outcome bit could not learn, so they wait on the operator's look.
   */
  readonly unknownOutcomes: number;
  /** The latest moment the goal, an intent, an attempt or a round under it moved. */
  readonly updatedAt: number;
  /** The planner round that finished it, when the planner did (goal-loop slice 4a). */
  readonly endedRoundId: string | null;
  /** That round's number in the goal, from 1; 0 when the planner did not finish it. */
  readonly endedRoundNumber: number;
  /** That round's nothing-new streak, when there is one. */
  readonly endedRoundStreak: number | null;
  /** The pause it is in, when an agent that plans it made it (round savepause1). */
  readonly pausedByPlanner: GoalPauseView | null;
  /**
   * The goal's wind-down while it is in progress (slice 6d), or null: when it started — its
   * clock — why, and the round it does not ask (the one that recorded Met).
   */
  readonly windDown: StoredWindDown | null;
}

/** A goal's wind-down in progress (slice 6d, migration 0024). */
export interface StoredWindDown {
  readonly startedAt: number;
  readonly why: "paused" | "ended" | "completed";
  readonly roundId: string | null;
}

/**
 * Whether a goal needs the operator, why and how much. **The one derivation**: the Goals
 * list, the goal picker, the goal's tabs and Agent sessions all read
 * {@link StoredGoal.attention}, which is this over {@link StoredGoal.needsYou}. The rule of
 * what waits is `needsYou.ts`'s, and what is counted is on the contract's `GoalAttention`.
 */
export const goalAttention = (
  waiting: readonly StoredNeedsYou[],
): GoalAttention => ({
  needed: waiting.length > 0,
  count: waiting.length,
  intents: new Set(
    waiting.flatMap((each) => (each.intentId === null ? [] : [each.intentId])),
  ).size,
  reasons: NeedsYouKind.literals.flatMap((kind) => {
    const count = waiting.filter((each) => each.kind === kind).length;
    return count === 0 ? [] : [{ kind, count }];
  }),
});

/** Longest wait first; equal times keep one order. */
const byLongestWait = (
  waiting: readonly StoredNeedsYou[],
): readonly StoredNeedsYou[] =>
  [...waiting].sort(
    (a, b) => a.since - b.since || a.subjectId.localeCompare(b.subjectId),
  );

/**
 * An intent's advisory suggestion for how to run it, as stored.
 *
 * Null is no opinion, field by field. Never provenance: `attempts` records what ran.
 */
export interface StoredIntentSuggestion {
  readonly instanceId: string | null;
  readonly model: string | null;
  /** Null, never `[]`: an empty list would claim an opinion. See `AddIntentInput`. */
  readonly modelOptions: readonly ModelOptionSelection[] | null;
}

/**
 * One intent as the store reads it, with its anchors and how many attempts it has had.
 *
 * Like {@link StoredGoal}, deliberately not the contract's `IntentView`: the browser API
 * maps one to the other field by field. `addressesDimension` is the wire alias a briefing
 * prints, derived from the dimension row at read time rather than stored a second time.
 */
export interface StoredIntent {
  readonly intentId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly question: string;
  readonly status: IntentStatus;
  readonly anchoredTo: readonly string[];
  readonly addressesDimension: string | null;
  readonly createdAt: number;
  readonly claimedByAttemptId: string | null;
  readonly suggestion: StoredIntentSuggestion;
  readonly attemptCount: number;
  /** How a round's main agent promoted it (goal-loop slice 4a), or `null`. */
  readonly promotion: IntentPromotion | null;
  /** Its workers, in order; empty for the goal's default worker. */
  readonly workers: readonly IntentWorker[];
  /** What the main agent cited when it closed it; kept after a reopen. */
  readonly closure: IntentClosure | null;
  /** The operator's reason, while it is `rejected` (goal-loop slice 5a). */
  readonly rejection: IntentRejection | null;
  /** Workers the operator suggested, appended to the end of the chain. */
  readonly suggestedWorkers: readonly IntentWorker[];
  /** How many times its chain was started. */
  readonly chainRun: number;
  /** The running chain's next worker (0-based), or `null` when no chain is running. */
  readonly chainNext: number | null;
  /**
   * The goal's fallback worker once it started in this chain run (round workerfb1): its place
   * in the chain is then fixed, whatever the operator suggests or the settings say later.
   */
  readonly fallbackRan: {
    readonly index: number;
    readonly worker: IntentWorker;
  } | null;
  /**
   * Who refused, while it is open because its workers' refusals left it without an answer
   * (round workerfb1); empty for any other. It waits for a decision, and nobody works on it.
   */
  readonly refusedWorkers: readonly RefusedWorker[];
  /** When it reached its current outcome, or `null`. */
  readonly completedAt: number | null;
  /**
   * The worker skills chosen for it when it was created, by name and in order (findings loop
   * F3). Names only: each of its workers is handed the skills' current text.
   */
  readonly workerSkills: readonly string[];
  /** What it is for (findings loop F5): fixed at creation; `exploration` before kinds. */
  readonly kind: IntentKind;
  /** What a fact-check intent checks, in the planner's words; null for any other kind. */
  readonly statement: string | null;
  /** A finding intent's declared markers, each with its id (`P1`, `A1`, `N1`); else empty. */
  readonly markers: readonly IntentMarker[];
  /** The exploration intents a finding intent builds on, in order; else empty. */
  readonly linkedIntentIds: readonly string[];
}

/**
 * What a successful claim hands the run: the intent as it was taken, and its goal's words.
 *
 * Everything a run needs to start comes from here and none of it from the request — the
 * prompt is `question` — so a run is exactly the intent that was claimed.
 */
export interface ClaimResult {
  readonly intentId: string;
  readonly goalId: string;
  /** The goal's objective, for the attempt's provenance text. */
  readonly goal: string;
  readonly question: string;
  readonly suggestion: StoredIntentSuggestion;
  /** The attempt now holding the claim: the one the caller named. */
  readonly claimedByAttemptId: string;
  /** The chain run this claim belongs to (goal-loop slice 5a). */
  readonly chainRun: number;
  /** How many attempts the intent had before this one. */
  readonly earlierAttempts: number;
}

/**
 * How a claim relates to the intent's worker chain (goal-loop slice 5a).
 *
 * - `new_run` — "Run this intent": from `open`, a new chain run starts at worker 0.
 * - `continue` — from `open`, within the current run: Resume in another worker…, or the next
 *   worker after a refused start gave the claim back.
 * - `handover` — from `claimed`, held by `from`, which has settled: the chain moving on to its
 *   next worker without the intent ever being free in between.
 */
export type ClaimMode =
  | { readonly _tag: "new_run"; readonly index: number }
  | { readonly _tag: "continue"; readonly index: number }
  | {
      readonly _tag: "handover";
      readonly from: string;
      readonly index: number;
    };

/**
 * One claim the startup sweep gave back, and what it found when it looked.
 *
 * `attemptStatus` is null when the attempt the claim names has no row at all — the process
 * died between taking the claim and writing the attempt — and otherwise the status that
 * row holds, which is never `running`.
 */
export interface ReleasedClaim {
  readonly intentId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly claimedByAttemptId: string;
  readonly attemptStatus: string | null;
}

/** An attempt's identity plus the write-authority epoch a credential must carry. */
export interface AttemptAuthority {
  readonly attemptId: string;
  readonly writeFence: number;
}

/**
 * The result of settling an attempt.
 *
 * `effective` is the status the row holds afterwards, which is not always the one
 * requested: settlement only moves an attempt out of `running`, so a row recovery has
 * already settled keeps what recovery decided. `undefined` means there is no such
 * attempt row. `changed` is how a caller tells "I settled it" from "it was already
 * settled" without comparing statuses and guessing.
 */
export interface AttemptSettlement {
  readonly requested: AttemptTerminalStatus;
  readonly effective: AttemptExecutionStatus | undefined;
  readonly changed: boolean;
}

/**
 * A round's execution status and its disposition, both the contract's.
 *
 * These two vocabularies were declared here while a round was not a thing a browser could
 * see. Slice 7 gives rounds a route, so they are now `@bit/contracts`'s
 * (`contracts/plan.ts`, where the prose for each value lives) and re-exported from this
 * module for its own call sites. **Aliases rather than a second copy**: two spellings of
 * one vocabulary is how a stored value and a wire value come to disagree, and the column
 * decoders below `satisfies` these types, so a value this store could write that the
 * contract does not declare is a compile error.
 */
export type {
  PausingAgent,
  PlannedDisposition,
  RoundDisposition,
  RoundStatus,
} from "@bit/contracts";

/** The statuses a round can be settled into. */
export type RoundTerminalStatus = Exclude<RoundStatus, "running">;

/**
 * Why an import's authority period ended (`0027`), and the whole list of things that end
 * one. Only `operator` means the authority is over; the others are a process letting go of
 * a session it can no longer, or no longer wants to, hold. See `0027` for the rule, and
 * `0004_import_session_process_gone` for `process_gone`.
 */
export const ImportSessionEndReason = Schema.Literals([
  "operator",
  "shutdown",
  "refused",
  "process_gone",
  "open_failed",
]);
export type ImportSessionEndReason = typeof ImportSessionEndReason.Type;

/**
 * What opening a planner round needs. Host-owned ids, like {@link SeedInput}'s.
 *
 * No `targetId`: the {@link HostContext} that opens the round carries it, and a second
 * copy here would be a field a caller could set to a different target from the one whose
 * authority it is acting under.
 */
export interface OpenRoundInput {
  readonly goalId: string;
  readonly roundId: string;
  /**
   * How many intents this round may add. Stored so the limit a round was opened under is
   * a fact about the round; `addRoundIntent` enforces it inside its own write
   * transaction (the spec's decision 10).
   */
  readonly budget: number;
  /** See {@link SeedInput.harnessInstanceId}: null until a session exists. */
  readonly harnessInstanceId: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly harnessSessionId: string | null;
  /**
   * The settings the round runs under, snapshot when it opens (goal-loop slice 4a). Its
   * chain becomes the round's stages, written in the same transaction. Absent or `null`
   * opens a round with no stages, as every round did before the chain.
   */
  readonly chain?: RoundChain | null | undefined;
  /**
   * The planner notes this round's briefing listed (goal-loop slice 4b): those still
   * waiting become the round's set, in this transaction. Absent takes every note waiting.
   */
  readonly notes?: readonly string[] | undefined; /**
   * What started it (goal-loop slice 6c), and the intents whose outcome did. Absent records
   * nothing, as a round from before.
   */
  readonly startedBy?: RoundTrigger | undefined;
  readonly startedFor?: readonly string[] | undefined;
  /**
   * Where the graph stood when this round's opening and briefing were read (goal port G2
   * fix 2): the observation sequence and the clock, each read before them. The next round's
   * "what changed" and its `since_last_round` are measured from here, so whatever this
   * round's planner was not shown is shown to the next. Absent stores none, and the round is
   * measured from its start.
   */
  readonly briefedAt?:
    { readonly sequence: number; readonly at: number } | undefined;
}

/**
 * What the main agent decided about one intent it promotes (goal-loop slice 4a).
 *
 * `workerStages` are chain stage numbers, in order: each must be the stage that drafted the
 * promoted draft, a stage that appended a suggestion to it, or the main agent's own. Empty
 * stores the round's default worker.
 */
export interface RoundPromotionInput {
  readonly draftId: string | null;
  readonly note: string | null;
  readonly needsApproval: boolean;
  readonly approvalReason: string | null;
  readonly workerStages: readonly number[];
  /**
   * The worker definition its workers run as (goal-loop slice 5b), checked by the caller
   * against the target's active worker definitions. Absent: the round's default worker's.
   */
  readonly workerDefinition?: string | undefined;
  /**
   * The worker skills its workers are handed, by name and in order (findings loop F3). Every
   * name must be a worker skill the target offers when the intent is created — checked in
   * the add's own transaction, against the skill records — or the add is refused naming the
   * ones it may choose. Absent or empty: none. A name given twice is stored once.
   */
  readonly workerSkills?: readonly string[] | undefined;
  /**
   * Proposed as a side-quest (findings loop F8b): held as `proposed` whatever the goal's
   * approval setting, marked `approvalBy: "side_quest"`, with `approvalReason` as its why.
   */
  readonly sideQuest?: true | undefined;
}

/**
 * What a side-quest proposal answers (findings loop F8b): the intent it made, or — when its
 * question is already proposed, open, running or rejected in the goal — that one, unchanged.
 */
export interface ProposeIntentResult {
  readonly intentId: string;
  /** Its status now: `proposed` for a new one; an existing one's own. */
  readonly status: IntentStatus;
  /** True when the question was already there and nothing was written. */
  readonly existing: boolean;
  /** An existing one's operator reason when it is rejected; null otherwise. */
  readonly rejectionReason: string | null;
  /** An existing one's question, verbatim; the proposal's own for a new one. */
  readonly question: string;
  readonly nodes: readonly string[];
  readonly replayed: boolean;
  readonly budget: number;
  readonly intentsAdded: number;
}

/** {@link ProposeIntentResult} as its receipt stores it. */
const ProposeIntentReceipt = Schema.Struct({
  intentId: Schema.String,
  status: IntentStatus,
  existing: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.String),
  question: Schema.String,
  nodes: Schema.Array(Schema.String),
});

/** What closing a draft needs. */
export interface CloseDraftInput {
  readonly operationId: string;
  readonly intentId: string;
  readonly draftId: string;
  readonly attemptIds: readonly string[];
  readonly conditions: string;
  readonly reason: string;
}

/** What saving a goal's run order needs (round intentorder): the whole list, first to start first. */
export interface SetIntentOrderInput {
  readonly operationId: string;
  readonly intentIds: readonly string[];
  /** One reason for the list. */
  readonly reason: string;
}

/** What a saved run order came to, read in the transaction that saved it. */
export interface SetIntentOrderResult {
  /** Every waiting intent of the goal in the order they start, the unlisted ones included. */
  readonly runOrder: readonly {
    readonly intentId: string;
    readonly listed: boolean;
  }[];
  /** Listed ones the operator has not approved yet: each takes its place once approved. */
  readonly awaitingApproval: readonly string[];
  /** Listed ones that do not wait to start: left out of the saved list, each with why. */
  readonly skipped: readonly {
    readonly intentId: string;
    readonly why: string;
  }[];
  readonly replayed: boolean;
}

/** {@link SetIntentOrderResult} as its receipt stores it. */
const SetIntentOrderReceipt = Schema.Struct({
  runOrder: Schema.Array(
    Schema.Struct({ intentId: Schema.String, listed: Schema.Boolean }),
  ),
  awaitingApproval: Schema.Array(Schema.String),
  skipped: Schema.Array(
    Schema.Struct({ intentId: Schema.String, why: Schema.String }),
  ),
});

/** What withdrawing a waiting intent needs (round intentorder). */
export interface WithdrawIntentInput {
  readonly operationId: string;
  readonly intentId: string;
  readonly reason: string;
  /** The attempts whose results answer it or make it pointless; may be empty. */
  readonly attemptIds: readonly string[];
}

/** A round's identity plus the write-authority epoch a credential must carry. */
export interface RoundAuthority {
  readonly roundId: string;
  readonly writeFence: number;
  /**
   * Where this target's graph stood when the round opened. **Provenance, not a snapshot.**
   *
   * The planner reads the graph live and sees its own writes inside the round (the spec's
   * decision 9), so this records only where it started. Nothing may read it as "the state
   * this round saw", and nothing compares a later read against it to decide staleness.
   */
  readonly startedAtSequence: number;
}

/**
 * One planner round as the store reads it.
 *
 * `status` and `disposition` are decoded through this module's vocabularies, like
 * {@link StoredGoal}'s are through the contract's: nothing but this store writes either
 * column, so a value outside the set is corruption and belongs in a typed error naming
 * the row.
 */
/** A steer held for a round's main agent (`round_steers`, goal-loop slice 4a fix 2). */
export interface StoredSteer {
  readonly messageId: string;
  readonly roundId: string;
  readonly goalId: string;
  readonly targetId: string;
  /** The goal agent's scope: whose steer it is, and where its records are shown. */
  readonly callerScope: string;
  readonly operationId: string;
  readonly directive: string;
  readonly urgency: "queued" | "preemptive";
  readonly state: typeof RoundSteerState.Type;
  readonly reason: typeof SteerNotDeliveredReason.Type | null;
  readonly queuedAt: number;
  readonly settledAt: number | null;
}

export interface StoredRound {
  readonly roundId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly status: RoundStatus;
  readonly writeFence: number;
  readonly harnessSessionId: string | null;
  readonly harnessInstanceId: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  /** See {@link RoundAuthority.startedAtSequence}. Provenance. */
  readonly startedAtSequence: number;
  readonly budget: number;
  readonly disposition: RoundDisposition | null;
  /**
   * Why, in the planner's own words, or null when no disposition was recorded.
   *
   * Moves with {@link disposition} and never without it (migration `0020`): a disposition
   * with no rationale is not a state this store writes. A round that predates the column
   * reads null here whatever its disposition says, which that migration records.
   */
  readonly dispositionRationale: string | null;
  /** The constraint its pause named (round savepause1); null for any other end. */
  readonly pauseConstraintId: string | null;
  /** That constraint's rule: as it was when the goal was paused, else as it stands now. */
  readonly pauseConstraintRule: string | null;
  /** The agent that recorded the pause; null for any other end. */
  readonly pauseAgent: PausingAgent | null;
  /** Whether that pause took effect: not when the operator came first. */
  readonly pausedGoal: boolean;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** The settings it ran under, or `null` for a round from before the chain. */
  readonly chain: RoundChain | null;
  /** Whether the whole chain found nothing new; `null` until it settles. */
  readonly nothingNew: boolean | null;
  /** Nothing-new rounds in a row, ending with this one. */
  readonly nothingNewStreak: number;
  /**
   * It found nothing new while work was in flight (goal-loop slice 6c): it neither counted
   * nor reset the streak, which {@link nothingNewStreak} carries on.
   */
  readonly nothingNewInFlight: boolean;
  /** An evaluator failed twice, so the end that stands is unchecked (round fallback1). */
  readonly notChecked: boolean;
  /** The refusal that ended the round, or null ({@link roundStopOf}). */
  readonly stopped: RoundStop | null;
  /** The graph sequence when it settled. */
  readonly endedAtSequence: number | null;
  /** What started it (slice 6c), or null for a round from before. */
  readonly startedBy: RoundTrigger | null;
  /** The intents whose outcome started it. */
  readonly startedFor: readonly string[];
}

/**
 * Who settled a round, and what they knew when they did.
 *
 * The same distinction `attempt.settled`'s `settledBy` carries, and the same reason for
 * carrying it: "a supervisor watched this round finish" and "a sweep found the row after
 * the process that owned it died" are different facts about how much is known, and a
 * reader of the log alone has no other way to tell them apart.
 *
 * It is a parameter of {@link ObservationStore.settleRound} rather than two functions,
 * because the write is identical. Attempts split the two paths (`settleAttempt` and
 * `recordRecovery`) only because recovery there writes an `attempt_recoveries` row as
 * well, and a round has no such table.
 *
 * **Tagged, so that `observed` is present exactly when it means something.** A sweep asked
 * the harness and has its answer; a supervisor's three sources are a `TerminalOutcome` and
 * an interruption it caused, which is not a harness observation. Carrying it durably
 * matters because the round vocabulary collapses three of those answers into one status:
 * `uncertain` from `missing` ("the session is gone") and `uncertain` from `unreachable`
 * ("we could not ask") are different facts, and without this the distinction would survive
 * only in a log line a restart loses. An optional field would have let a sweep forget to
 * say, which is the same objection that makes `settledBy` itself required.
 */
export type RoundSettler =
  | {
      readonly _tag: "supervisor";
      /** The operator stopped it (Stop round): a pause it had recorded takes no effect. */
      readonly stoppedByOperator?: boolean | undefined;
    }
  | {
      readonly _tag: "recovery";
      /** The harness abstraction's answer, verbatim, as `RecoveryWrite.observed` is. */
      readonly observed: HarnessObservedStatus;
    };

/**
 * The result of settling a round. The shape of {@link AttemptSettlement}, for the reason
 * that one has it: a caller has to tell "I settled it" from "it was already settled"
 * without comparing statuses and guessing.
 */
export interface RoundSettlement {
  readonly requested: RoundTerminalStatus;
  readonly effective: RoundStatus | undefined;
  readonly changed: boolean;
  /**
   * The goal this settlement finished, when it did (goal-loop slice 4a): `completed_not_met`
   * after "End as not met after" nothing-new rounds in a row. A Met goal is finished earlier,
   * by the disposition itself. Absent when the goal goes on.
   */
  readonly finishedGoal?: "completed_not_met" | undefined;
  /** It paused the goal: an agent of the round had recorded that (round savepause1). */
  readonly pausedGoal?: boolean | undefined;
}

/** What a reconciler asks the store to record about one attempt. */
export interface RecoveryWrite {
  readonly attemptId: string;
  /** The harness abstraction's answer, verbatim. */
  readonly observed: HarnessObservedStatus;
  /** The status this answer maps onto, before no-regression rules are applied. */
  readonly proposedStatus: AttemptExecutionStatus;
  readonly detail: string;
  /**
   * For an attempt whose worker ended it with `end_attempt` while its goal wound down (bug-
   * forge C3 fix 2, N1): what the sweep read of its wind-down. `answered` — the end was its
   * answer and nothing else was in flight, so the wind-down ran its course; otherwise the
   * calls still in flight when the server stopped, one per line, which stay uncertain.
   * Absent, a wind-down the server stopped under is recorded as cut off, every call kept on
   * the row uncertain.
   */
  readonly windDown?:
    | { readonly answered: true }
    | { readonly answered: false; readonly inFlight: string | null }
    | undefined;
}

/** What the store decided, after applying the no-regression and fencing rules. */
export interface RecoveryOutcome {
  readonly attemptId: string;
  readonly observed: HarnessObservedStatus;
  /**
   * The status the attempt held when this answer arrived.
   *
   * Part of what identifies the reconciliation durably, so it is reported rather than
   * left to be inferred from `status`: "running became uncertain" and "uncertain stayed
   * uncertain" are different events that `status` alone cannot tell apart.
   */
  readonly priorStatus: AttemptExecutionStatus | undefined;
  /** Absent when no such attempt row exists; nothing was recorded in that case. */
  readonly status: AttemptExecutionStatus | undefined;
  readonly disposition: RecoveryDisposition | undefined;
  readonly fenceBefore: number;
  readonly fenceAfter: number;
  /**
   * How many times this exact reconciliation state has been recorded — the same
   * attempt, harness answer, prior status, resulting status, disposition and fence
   * movement. A different disposition or a different prior status is a different
   * record, not another count on this one.
   */
  readonly times: number;
  /**
   * Observations this store held for the attempt when it was reconciled.
   *
   * Recorded as a fact, never consulted as evidence: a session that wrote nothing here
   * may still have changed the target.
   */
  readonly observationsAtRecovery: number;
  readonly detail: string;
}

/**
 * The counter an observation's `sequence` comes from.
 *
 * Per target, because the counter lives in the target's own file (DECISIONS.md §8:
 * "cursors belong to a particular target event log, not a global sequence across
 * independent target files"). It is **not** renumbered by the two-tier split: an
 * observation's id is `obs_<sequence>_<attemptId>` and every dimension alias a briefing
 * has printed is built from it, so renumbering would rewrite primary keys and invalidate
 * addresses already in circulation. Each file carries the counter it has, forward.
 */
const SEQUENCE_NAME = "observations";

/**
 * The counter triaged claims are numbered from (findings loop F4): its own, so a claim the
 * triager dismisses leaves no gap in the observations' sequence — it never was one.
 */
const TRIAGE_SEQUENCE_NAME = "triage";

/** A claim as it was sent, stored whole on its triage row until its verdict is in. */
export const TriageInputJson = Schema.fromJsonString(
  RecordObservationInputSchema,
);
const encodeTriageInput = Schema.encodeSync(TriageInputJson);

/** An `end_attempt` call as it was sent, stored whole on its result's triage row (F5). */
const EndInputJson = Schema.fromJsonString(EndAttemptInput);
const encodeEndInput = Schema.encodeSync(EndInputJson);

/** The requests an input cites, as they are stored and shown. */
export const storedRequests = (
  input: Pick<RecordObservationInput, "requests">,
): readonly StoredCitedRequest[] =>
  (input.requests ?? []).map((request) => ({
    caidoId: request.caidoId,
    kind: request.kind,
    whyNotReplayed: request.whyNotReplayed ?? null,
    ...(request.identifies === undefined
      ? {}
      : { identifies: request.identifies }),
  }));

/**
 * A claim with nothing the store can refuse: no asset links, node, connections, addressed
 * questions or abouts. What is left — the claim, its cases, its questions' text and the requests it
 * cites — needs no row but its own (round graphids).
 */
const bareClaim = (input: RecordObservationInput): RecordObservationInput => {
  const rest = { ...input };
  delete rest.assets;
  delete rest.node;
  delete rest.connections;
  return {
    ...rest,
    addressesDimensions: [],
    untestedDimensions: input.untestedDimensions.map(untestedDimensionText),
  };
};

/** The one case of {@link rowClaim}: an observation has at least one. */
const UNREADABLE_CASE: RecordObservationInput["cases"][number] = {
  id: "unreadable",
  purpose: "The claim's own cases no longer read.",
  actors: [
    {
      id: "worker",
      account: null,
      role: null,
      clientIdentity: "The worker that sent the claim.",
    },
  ],
  relationships: [],
  actions: [
    {
      actorId: "worker",
      method: "-",
      endpoint: "-",
      description: "Not readable.",
      requestCount: 0,
      observedBehavior: "Not readable.",
      evidenceRefs: [],
    },
  ],
  configuration: "Not readable.",
  windowStart: 0,
  windowEnd: 0,
  testBounds: "Not readable.",
  limitations: [],
};

/** The same, from the row's own columns, for a claim whose stored input no longer reads. */
const rowClaim = (row: TriageSettleRow): RecordObservationInput => ({
  operationId: row.operation_id,
  testedClaim: row.tested_claim,
  outcome: "positive",
  resultLine: row.result_line,
  setup: "Not readable: the claim as the worker sent it no longer reads.",
  cases: [UNREADABLE_CASE],
  interpretation: "Not readable.",
  limitations: [],
  untestedDimensions: [],
  addressesDimensions: [],
});

/** What settling a claim reads of its row. */
interface TriageSettleRow {
  readonly id: string;
  readonly created_at: number;
  readonly target_id: string;
  readonly intent_id: string;
  readonly attempt_id: string;
  readonly operation_key: string;
  readonly operation_id: string;
  readonly caller_scope: string;
  readonly harness_session_id: string;
  readonly worker_id: string;
  readonly request_hash: string;
  readonly claim_key: string;
  readonly tested_claim: string;
  readonly result_line: string;
  readonly input: string;
  readonly status: string;
  readonly verdict_reason: string | null;
  readonly dismissal: number | null;
  readonly observation_id: string | null;
  /** `observation`, or `result` for a positive result checked in `end_attempt` (F5). */
  readonly subject: string;
  readonly decided_by: string | null;
}

/**
 * Whether a result's row is one **voided** rather than dismissed (F5 review 1, N3): the
 * positive it rested on was dismissed while the result was checked, so the check came to
 * nothing. The row keeps F4's shape — `dismissed`, with no observation under it — and is
 * told apart by having **no dismissal number**: it was nobody's verdict on the result, so
 * it counts as none of the worker's three, is no evidence the requests were checked, and
 * contests no observation. `VOIDED_RESULT_SQL` is the same test in a statement.
 */
const isVoidedResult = (row: {
  readonly subject: string;
  readonly status: string;
  readonly dismissal: number | null;
  readonly observation_id: string | null;
}): boolean =>
  row.subject === "result" &&
  row.status === "dismissed" &&
  row.dismissal === null &&
  row.observation_id === null;

/** {@link isVoidedResult} as a condition on `observation_triage`. */
const VOIDED_RESULT_SQL =
  "(subject = 'result' AND status = 'dismissed' AND dismissal IS NULL AND observation_id IS NULL)";

/** Who a voided result's row names: whoever dismissed the positive it rested on. */
const voidedByOf = (decidedBy: string | null): "triager" | "operator" =>
  decidedBy === "operator" ? "operator" : "triager";

/** What {@link ObservationStore.beginTriage} answers. */
export type TriageBegun =
  | { readonly _tag: "replayed"; readonly result: RecordObservationResult }
  | { readonly _tag: "running"; readonly triageId: string }
  | {
      readonly _tag: "dismissed";
      readonly triageId: string;
      readonly reason: string;
      readonly dismissal: number;
    }
  | { readonly _tag: "started"; readonly triageId: string };

/** What a claim came to, as {@link ObservationStore.settleTriage} answers. */
export type TriageSettled = {
  readonly triageId: string;
  readonly targetId: string;
  readonly intentId: string;
  readonly attemptId: string;
} & (
  | {
      readonly _tag: "recorded";
      readonly result: RecordObservationResult;
      /**
       * Constraints and facts (surface tree ST4) that followed a gRPC re-declaration when
       * this settlement recorded the observation (ST3b-2 review 1, M1): told once by whoever
       * waits on the triage. Absent on a replay, which wrote nothing.
       */
      readonly treeChanges?: readonly TreeChange[];
    }
  /** A positive result's triage (findings loop F5): the attempt's end, as it was written. */
  | { readonly _tag: "ended"; readonly result: EndAttemptResult }
  | {
      readonly _tag: "dismissed";
      readonly reason: string;
      readonly dismissal: number;
      /** The intent's kind, for a dismissed **result**: what its refusal names. */
      readonly resultKind?: IntentKind;
      /**
       * Set when a result was **voided, not dismissed** (F5 review 1, N3): the positive it
       * rested on was dismissed while it was checked, by whoever this names. No verdict
       * of the triager's on the result, and no dismissal of the worker's three.
       */
      readonly voidedBy?: "triager" | "operator";
    }
);

/** What {@link ObservationStore.beginAttemptEnd} answers: see its own note. */
export type AttemptEndBegun =
  | { readonly _tag: "ended"; readonly result: EndAttemptResult }
  | { readonly _tag: "running"; readonly triageId: string }
  | { readonly _tag: "started"; readonly triageId: string }
  | {
      readonly _tag: "dismissed";
      readonly triageId: string;
      readonly reason: string;
      readonly dismissal: number;
      readonly resultKind: IntentKind;
      /** See {@link TriageSettled}: voided, by whom, rather than dismissed. */
      readonly voidedBy?: "triager" | "operator";
    };

/**
 * The event log's counter, and the outbox's.
 *
 * Two counters rather than one shared with each other or with observations. Sharing would
 * mean a transaction that wrote one event and one request consumed two numbers, leaving
 * the events table with gaps — and a gap is the one thing a consumer reading
 * `WHERE sequence > cursor` cannot tell from a loss. Separate counters keep each sequence
 * dense: a rollback discards its own bump along with everything else in the transaction.
 */
const EVENT_SEQUENCE_NAME = "events";
const OUTBOX_SEQUENCE_NAME = "outbox";

/** Stable key ordering so a retry hashes identically to the original call. */
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
};

/**
 * The fingerprint a retry is compared against.
 *
 * Over the caller **and** the input, not the input alone. The receipt key already
 * namespaces an operation id to one caller scope, so this is the finer check: the same
 * operation id from the same scope but under a different attempt, session or worker is a
 * different request, and answering it with the first one's result would attach provenance
 * that nothing recorded. `canonical` sorts keys so a retry that serialises its fields in
 * another order still hashes identically.
 */
/**
 * What a receipt hash covers about the caller.
 *
 * The **authority fields, not the discriminant.** `_tag` carries nothing `callerScope`
 * does not already — the four scope shapes are distinct by construction
 * ({@link callerScopeOf}) — and leaving it out keeps an attempt caller's digest
 * byte-identical to what it was before {@link CallerContext} became a union, so a receipt
 * written by an earlier build still *replays* on an upgraded database instead of reading
 * as a conflict. A receipt that stops matching is the one failure mode a worker cannot
 * tell from lost evidence, so it is worth this much care.
 *
 * Every kind's own identity fields are in the digest, which is what makes the hash a
 * statement about who asked as well as what they asked for.
 */
const callerDigest = (
  caller: CallerContext | HostContext,
): Record<string, unknown> => {
  const fields: Record<string, unknown> = { ...caller };
  delete fields["_tag"];
  return fields;
};

/**
 * `record_observation`'s refusal for a reason that is missing or misplaced (findings loop
 * F1), in the tool's own style: what is wrong, what to change, that nothing was recorded,
 * and how to send it again. It says nothing about ending the attempt: the observation is
 * what needs fixing.
 */
export const observationReasonRefusal = (
  problem: "missing" | "misplaced",
  outcome: string,
): string =>
  problem === "missing"
    ? `inconclusive_reason is missing: an inconclusive observation must say why the test could not decide the claim. Add inconclusive_reason with one of: ${inconclusiveReasonChoices()}. Nothing was recorded: send the same observation again under the same operation_id with inconclusive_reason added`
    : `inconclusive_reason was given with a ${outcome} outcome: it belongs only to an inconclusive observation. Remove inconclusive_reason and keep the outcome as you judged it. Nothing was recorded: send the same observation again under the same operation_id without inconclusive_reason`;

/** Why `end_attempt` needs a handoff summary, as its refusals say it. */
const handoffSummaryNeed = (verdict: string | null): string =>
  `${verdict === null ? "an end without a verdict" : `${verdict === "inconclusive" ? "an" : "a"} ${verdict} verdict`} hands the intent on, so write the summary the next worker starts from — what you tried, what you saw, what you could not tell and what you would try next`;

/** `end_attempt`'s refusal for the same two problems, about its verdict. */
export const attemptEndReasonRefusal = (
  problem: "missing" | "misplaced",
  verdict: string | null,
): string =>
  problem === "missing"
    ? `inconclusive_reason is missing: an inconclusive verdict must say why you could not get further. Add inconclusive_reason with one of: ${inconclusiveReasonChoices()}. Nothing was recorded and your attempt has not ended: send the same end_attempt call again under the same operation_id with inconclusive_reason added`
    : `inconclusive_reason was given with ${verdict === null ? "no verdict" : `a ${verdict} verdict`}: it belongs only to an inconclusive verdict. Remove inconclusive_reason and keep ${verdict === null ? "the call" : "the verdict"} as it is. Nothing was recorded and your attempt has not ended: send the same end_attempt call again under the same operation_id without inconclusive_reason`;

/** How an `end_attempt` refusal closes: nothing happened, and what to send. */
const END_NOT_RECORDED =
  "Nothing was recorded and your attempt has not ended: send the end_attempt call again under the same operation_id";

/** The constraint an end names: absent, null and blank are all none. */
const constraintIdOf = (input: EndAttemptInput): string | null => {
  const id = input.constraintId?.trim() ?? "";
  return id === "" ? null : id;
};

/**
 * Why a finding intent's Positive end was refused (findings loop F6b-1): no accepted report
 * of the worker's session. Names the newest report when there is one, and what to do.
 */
export const positiveFindingEndRefusal = (
  newest: { readonly id: string; readonly state: string } | undefined,
): string => {
  const still = "Nothing was recorded: your attempt is still running";
  if (newest === undefined)
    return `a finding intent ends Positive only on a report bit's reviewer accepted, and you have submitted none. ${still}. Export your proofs into proofs/, call submit_report, then await_report_verdict; end Positive once it answers accepted`;
  switch (newest.state) {
    case "received":
    case "triaging":
    case "reviewing":
      return `a finding intent ends Positive only on an accepted report, and your report ${newest.id} is still under review. ${still}. Call await_report_verdict with report_id '${newest.id}' and end Positive once it answers accepted`;
    case "review_failed":
      return `a finding intent ends Positive only on an accepted report, and your report ${newest.id} is waiting for the operator: its review failed. ${still}. Call await_report_verdict with report_id '${newest.id}' for the operator's decision`;
    default:
      return `a finding intent ends Positive only on an accepted report, and your report ${newest.id} was ${newest.state}. ${still}. Fix what its verdict says and submit_report again under a new operation_id, or end negative or inconclusive if the claim does not hold`;
  }
};

/**
 * Why an intent whose worker is parked on a report is not started (findings loop F6c):
 * said by every route that starts one — Run, Resume in another worker…, the loop.
 */
export const parkedClaimWords = (attemptId: string): string =>
  `its worker (attempt ${attemptId}) is parked: it submitted a report and waits for the verdict, and bit wakes it with it. A second worker on the intent would work the same claim twice. To hand the intent to another worker, stop the parked worker first (Stop worker… on its row)`;

/**
 * Why `end_attempt` is refused while the worker's own report is in flight (findings loop
 * F6c): with the triager or the reviewer, with the operator after a failed review, or
 * settled with a verdict the worker has not been given. The worker is not done until it
 * has the verdict; ending its turn instead parks it, and bit wakes the same session.
 */
export const reportHeldEndRefusal = (held: {
  readonly id: string;
  readonly state: string;
}): string => {
  const still = "Your attempt was NOT ended and nothing was recorded";
  switch (held.state) {
    case "received":
    case "triaging":
    case "reviewing":
      return `your report ${held.id} is still with the ${held.state === "reviewing" ? "reviewer" : "triager"}, and an attempt cannot end while its report is in flight. ${still}. Call await_report_verdict with report_id '${held.id}' to wait for the verdict, or end your turn now without calling end_attempt: bit wakes this same session with the verdict`;
    case "review_failed":
      return `your report ${held.id} could not be checked and is with the operator, who decides it, and an attempt cannot end while its report is in flight. ${still}. End your turn now without calling end_attempt: bit wakes this same session with the operator's decision`;
    default:
      return `your report ${held.id} has a verdict you have not read yet. ${still}. Call await_report_verdict with report_id '${held.id}' and act on what it answers before you end`;
  }
};

const hashRequest = (
  caller: CallerContext | HostContext,
  input: unknown,
): string =>
  new Bun.CryptoHasher("sha256")
    .update(canonical({ caller: callerDigest(caller), input }))
    .digest("hex");

/**
 * A dimension's id.
 *
 * Not derived from `(observation_id, position)`. An id that encoded the position would
 * reintroduce the positional identity migration `0008` exists to remove: the alias is
 * positional and resolved on the way in, and what it resolves *to* must not be. Sortable
 * by creation time is a different thing from derived-from-position, and the first is
 * useful to a reader in a way the second is dangerous.
 */
const newDimensionId = identifier.newDimensionId;

/** JSON text columns, declared once so reads and writes cannot disagree. */
const jsonList = Schema.fromJsonString(Schema.Array(Schema.String));
/** A finding intent's markers as their rows are read: kind and text, in stored order. */
const jsonMarkers = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ kind: MarkerKind, text: Schema.String })),
);
const jsonCases = Schema.fromJsonString(
  Schema.NonEmptyArray(ObservationTestCase),
);
const jsonConditions = Schema.fromJsonString(SummaryObservationConditions);

/**
 * The `record_format` column's values, keyed by the contract's `_tag`.
 *
 * Storage stays snake_case like every other identifier in the schema, and the domain
 * stays camelCase, so the two spellings are mapped here once rather than at each use.
 */
const STORED_FORMAT = {
  caseBased: "case_based",
  summary: "summary",
} as const satisfies Record<ObservationRecordFormat, string>;

/**
 * How an observation row is stored.
 *
 * JSON columns are declared as JSON *codecs*, so reading a row is a decode with a typed
 * failure rather than `JSON.parse(...) as string[]`. The format-specific columns are
 * nullable here because one table holds both formats; {@link toObservation} is what turns
 * `record_format` plus those nullables into the contract's discriminated union, and it
 * fails rather than guess if a row's columns do not match the format it claims. The
 * database enforces the same pairing with a `CHECK`, so this is belt and braces on
 * purpose: the constraint stops bad rows being written, and the decode stops a
 * hand-edited one being believed.
 *
 * `record_format` is read as a plain string rather than a literal union so that an
 * unrecognised value reaches {@link toObservation} and is reported against the row that
 * holds it, instead of failing as an anonymous decode error.
 */
const StoredObservationRow = Schema.Struct({
  id: Schema.String,
  sequence: Schema.Int,
  record_format: Schema.String,
  target_id: Schema.String,
  intent_id: Schema.String,
  attempt_id: Schema.String,
  harness_session_id: Schema.String,
  worker_id: Schema.String,
  tested_claim: Schema.String,
  outcome: Schema.Literals(["positive", "negative", "inconclusive"]),
  /**
   * `0031`: why an inconclusive outcome is inconclusive (findings loop F1). Null on every
   * row that is not inconclusive, and on an inconclusive one recorded before it.
   */
  inconclusive_reason: Schema.NullOr(InconclusiveReason),
  /** `0022`: null on every row recorded before it (thin briefing 1). */
  result_line: Schema.NullOr(Schema.String),
  interpretation: Schema.String,
  limitations: jsonList,
  untested_dimensions: jsonList,
  recorded_at: Schema.Finite,
  setup: Schema.NullOr(Schema.String),
  cases: Schema.NullOr(jsonCases),
  summary_conditions: Schema.NullOr(jsonConditions),
  summary_observed_behavior: Schema.NullOr(Schema.String),
  summary_evidence_refs: Schema.NullOr(jsonList),
});
type StoredObservationRow = typeof StoredObservationRow.Type;

/**
 * The columns every observation read selects, derived from the row schema itself.
 *
 * `Schema.Struct` exposes its own `fields` (`effect/src/Schema.ts:3511`) and
 * `Object.keys` over them is declaration order, so a column added to
 * {@link StoredObservationRow} is selected without a second edit here. Writing the list
 * out again is the one mistake this file's result schemas cannot catch: a `SELECT` that
 * omits a required column fails at execution, and the compiler is happy either way.
 *
 * Interpolating this into statement text is safe in a way a value never is: every name
 * comes from a literal field record in this module, so there is nothing here a caller
 * can reach. Values still go in as bound parameters.
 *
 * The `INSERT` in `recordObservation` is not derived this way, because a hand-derived
 * column list has to line up positionally with a `VALUES` clause and nothing would check
 * that it still did. The library's own `sql.insert(record)` does keep the two in lockstep
 * — it walks one record's keys to build both (`effect/src/sql/Statement.ts:952`) — and is
 * the right tool if that statement is ever rewritten.
 */
const observationColumns = Object.keys(StoredObservationRow.fields).join(", ");

/**
 * A stored command receipt, with its result left as text.
 *
 * It was decoded here through `RecordObservationResult` when `record_observation` was the
 * only mutation. It cannot be now: one table holds receipts for three operations, and a
 * schema fixed at the query would fail to decode two thirds of them. The result is
 * therefore decoded by the operation that wrote it, through that operation's own schema
 * (see {@link makeStore}'s `replayResult`) — which keeps the typed boundary §20 insists
 * on. What is deliberately *not* done is `JSON.parse(text) as A`.
 */
const StoredReceipt = Schema.Struct({
  key: Schema.String,
  request_hash: Schema.String,
  result: Schema.String,
});

const SequenceRow = Schema.Struct({ value: Schema.Int });
const CountRow = Schema.Struct({ value: Schema.Int });

const IntentJoinRow = Schema.Struct({
  intent_id: Schema.String,
  question: Schema.String,
  target_id: Schema.String,
  goal: Schema.String,
});

/**
 * A goal row with its counts, as one statement returns it.
 *
 * `status` and `ended_by` are decoded through the contract's literals rather than left as
 * strings. That is the opposite choice to `AttemptRow.status`, and deliberately: an
 * attempt's status has a recovery vocabulary that an adopted database might extend, while
 * a goal's has exactly five values, a `CHECK` holds it to them, and nothing else writes it — a sixth is
 * corruption, and corruption belongs in a typed error naming the row.
 */
const GoalRow = Schema.Struct({
  id: Schema.String,
  target_id: Schema.String,
  title: Schema.String,
  ends_on_finding: Schema.Int,
  positive_criterion: Schema.NullOr(Schema.String),
  negative_criterion: Schema.NullOr(Schema.String),
  end_basis: Schema.NullOr(Schema.String),
  status: GoalStatus,
  created_at: Schema.Finite,
  started_at: Schema.NullOr(Schema.Finite),
  ended_at: Schema.NullOr(Schema.Finite),
  ended_by: Schema.NullOr(GoalEndedBy),
  end_reason: Schema.NullOr(Schema.String),
  ended_round_id: Schema.NullOr(Schema.String),
  ended_round_number: Schema.Int,
  ended_round_streak: Schema.NullOr(Schema.Int),
  paused_by_planner: Schema.NullOr(Schema.fromJsonString(GoalPauseView)),
  yolo: Schema.NullOr(Schema.fromJsonString(GoalYoloView)),
  intent_count: Schema.Int,
  attempt_count: Schema.Int,
  observation_count: Schema.Int,
  proposed_count: Schema.Int,
  open_count: Schema.Int,
  claimed_count: Schema.Int,
  positive_count: Schema.Int,
  inconclusive_count: Schema.Int,
  negative_count: Schema.Int,
  rejected_count: Schema.Int,
  closed_count: Schema.Int,
  needs_you: NeedsYouColumn,
  declined_count: Schema.Int,
  unknown_outcome_count: Schema.Int,
  pinned: Schema.Int,
  updated_at: Schema.Finite,
  /** The wind-down (slice 6d, migration 0024): in progress while started and not finished. */
  wind_down_started_at: Schema.NullOr(Schema.Finite),
  wind_down_why: Schema.NullOr(
    Schema.Literals(["paused", "ended", "completed"]),
  ),
  wind_down_round_id: Schema.NullOr(Schema.String),
  wind_down_finished_at: Schema.NullOr(Schema.Finite),
});

/**
 * The columns {@link GoalRow} names, as one `SELECT` list.
 *
 * Counts are correlated subqueries rather than joins: a join across intents, attempts
 * and observations multiplies rows (three attempts under an intent with five observations
 * is fifteen), and `COUNT(DISTINCT …)` over that product is the kind of thing that is
 * right until the day it is not. Each subquery counts one table once. Observations and
 * attempts both hang off an intent, so both are reached through `intents.goal_id`.
 */
const goalSelect = `SELECT goals.id AS id, goals.target_id AS target_id,
    goals.title AS title, goals.status AS status,
    goals.ends_on_finding AS ends_on_finding,
    goals.positive_criterion AS positive_criterion,
    goals.negative_criterion AS negative_criterion,
    goals.end_basis AS end_basis,
    goals.created_at AS created_at, goals.started_at AS started_at,
    goals.ended_at AS ended_at,
    goals.ended_by AS ended_by, goals.end_reason AS end_reason,
    goals.ended_round_id AS ended_round_id,
    (SELECT COUNT(*) FROM planner_rounds AS earlier, planner_rounds AS ender
       WHERE ender.id = goals.ended_round_id AND earlier.goal_id = goals.id
         AND (earlier.started_at < ender.started_at
              OR (earlier.started_at = ender.started_at AND earlier.id <= ender.id))
    ) AS ended_round_number,
    (SELECT nothing_new_streak FROM planner_rounds
       WHERE planner_rounds.id = goals.ended_round_id) AS ended_round_streak,
    (SELECT json_object('at', pause.paused_at, 'agent', COALESCE(pause.agent, 'bit'),
         'roundId', pause.round_id, 'reason', pause.reason,
         'roundNumber', (SELECT COUNT(*) FROM planner_rounds AS earlier
            WHERE earlier.goal_id = goals.id
              AND (earlier.started_at < pauser.started_at
                   OR (earlier.started_at = pauser.started_at AND earlier.id <= pauser.id))),
         'constraint', CASE WHEN pause.constraint_id IS NULL THEN NULL
           ELSE json_object('constraintId', pause.constraint_id,
                            'rule', pause.constraint_rule) END)
       FROM goal_pauses AS pause
       INNER JOIN planner_rounds AS pauser ON pauser.id = pause.round_id
       WHERE pause.goal_id = goals.id AND goals.status = 'paused'
         AND pause.resumed_at IS NULL) AS paused_by_planner,
    (SELECT json_object('since', goal_yolo.turned_on_at, 'by', goal_yolo.turned_on_by)
       FROM goal_yolo
       WHERE goal_yolo.goal_id = goals.id AND goal_yolo.turned_off_at IS NULL
         AND goals.status IN ('running', 'paused')) AS yolo,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id) AS intent_count,
    (SELECT COUNT(*) FROM attempts INNER JOIN intents ON intents.id = attempts.intent_id
       WHERE intents.goal_id = goals.id) AS attempt_count,
    (SELECT COUNT(*) FROM counted_observations AS observations INNER JOIN intents
         ON intents.id = observations.intent_id
       WHERE intents.goal_id = goals.id) AS observation_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'proposed') AS proposed_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'open') AS open_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'claimed') AS claimed_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'completed_positive') AS positive_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'completed_inconclusive') AS inconclusive_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'completed_negative') AS negative_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'rejected') AS rejected_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'closed_by_planner') AS closed_count,
    ${needsYouSql("goals.id")} AS needs_you,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status = 'rejected'
       AND json_extract(intents.rejection, '$.from') = 'proposed'
    ) AS declined_count,
    (SELECT COUNT(*) FROM intents WHERE intents.goal_id = goals.id
       AND intents.status IN ('open', 'claimed')
       AND (SELECT latest.status FROM attempts AS latest
              WHERE latest.intent_id = intents.id
              ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1) = 'uncertain'
    ) AS unknown_outcome_count,
    goals.pinned AS pinned,
    goals.wind_down_started_at AS wind_down_started_at,
    goals.wind_down_why AS wind_down_why,
    goals.wind_down_round_id AS wind_down_round_id,
    goals.wind_down_finished_at AS wind_down_finished_at,
    MAX(
      goals.created_at,
      COALESCE(goals.ended_at, 0),
      COALESCE(goals.status_changed_at, 0),
      COALESCE((SELECT MAX(intents.created_at) FROM intents
                 WHERE intents.goal_id = goals.id), 0),
      COALESCE((SELECT MAX(MAX(attempts.started_at, COALESCE(attempts.ended_at, 0)))
                  FROM attempts INNER JOIN intents ON intents.id = attempts.intent_id
                 WHERE intents.goal_id = goals.id), 0),
      COALESCE((SELECT MAX(MAX(planner_rounds.started_at,
                               COALESCE(planner_rounds.ended_at, 0)))
                  FROM planner_rounds WHERE planner_rounds.goal_id = goals.id), 0)
    ) AS updated_at
  FROM goals`;

const decodeEndBasis = Schema.decodeUnknownOption(
  Schema.fromJsonString(GoalEndBasis),
);

const toStoredGoal = (row: typeof GoalRow.Type): StoredGoal => ({
  goalId: row.id,
  targetId: row.target_id,
  title: row.title,
  endsOnFinding: row.ends_on_finding === 1,
  positiveCriterion: row.positive_criterion,
  negativeCriterion: row.negative_criterion,
  // A basis this build cannot read is shown as none, not as a refused goal.
  endBasis:
    row.end_basis === null
      ? null
      : Option.getOrNull(decodeEndBasis(row.end_basis)),
  status: row.status,
  createdAt: row.created_at,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  endedBy: row.ended_by,
  endReason: row.end_reason,
  endedRoundId: row.ended_round_id,
  endedRoundNumber: row.ended_round_number,
  endedRoundStreak: row.ended_round_streak,
  pausedByPlanner: row.paused_by_planner,
  yolo: row.yolo,
  intentCount: row.intent_count,
  attemptCount: row.attempt_count,
  observationCount: row.observation_count,
  windDown:
    row.wind_down_started_at !== null &&
    row.wind_down_finished_at === null &&
    row.wind_down_why !== null
      ? {
          startedAt: row.wind_down_started_at,
          why: row.wind_down_why,
          roundId: row.wind_down_round_id,
        }
      : null,
  ...goalStatusFacts(row),
});

const goalStatusFacts = (row: typeof GoalRow.Type) => {
  const intentStatus: IntentStatusCounts = {
    proposed: row.proposed_count,
    open: row.open_count,
    claimed: row.claimed_count,
    completedPositive: row.positive_count,
    completedInconclusive: row.inconclusive_count,
    completedNegative: row.negative_count,
    closedByPlanner: row.closed_count,
    rejected: row.rejected_count,
  };
  return {
    intentStatus,
    pinned: row.pinned === 1,
    attention: goalAttention(row.needs_you),
    needsYou: byLongestWait(row.needs_you),
    proposalsDeclined: row.declined_count,
    unknownOutcomes: row.unknown_outcome_count,
    updatedAt: row.updated_at,
  };
};

const jsonModelOptions = Schema.fromJsonString(
  Schema.Array(ModelOptionSelection),
);

/**
 * An intent row with its attempt count and, when it addresses a dimension, the raising
 * observation and position the wire alias is built from.
 *
 * `status` is decoded through the contract's literals, like {@link GoalRow}'s: a value
 * outside the five is corruption, and corruption belongs in a typed error naming the row.
 * `suggested_model_options` is decoded from its JSON here, so a stored list that no longer
 * matches the contract fails naming the row rather than reaching a browser.
 */
const IntentRowSchema = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  target_id: Schema.String,
  question: Schema.String,
  status: IntentStatus,
  created_at: Schema.Finite,
  claimed_by_attempt_id: Schema.NullOr(Schema.String),
  suggested_instance_id: Schema.NullOr(Schema.String),
  suggested_model: Schema.NullOr(Schema.String),
  suggested_model_options: Schema.NullOr(jsonModelOptions),
  dimension_observation_id: Schema.NullOr(Schema.String),
  dimension_position: Schema.NullOr(Schema.Int),
  attempt_count: Schema.Int,
  promotion: Schema.NullOr(Schema.String),
  workers: Schema.NullOr(Schema.String),
  closure: Schema.NullOr(Schema.String),
  rejection: Schema.NullOr(Schema.String),
  suggested_workers: Schema.NullOr(Schema.String),
  chain_run: Schema.Int,
  chain_next: Schema.NullOr(Schema.Int),
  fallback_ran: Schema.NullOr(Schema.String),
  refused_workers: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.Finite),
  worker_skills: jsonList,
  // What it is for, and what a kind carries beside its question (findings loop F5).
  kind: IntentKind,
  statement: Schema.NullOr(Schema.String),
  markers: jsonMarkers,
  linked_intent_ids: jsonList,
});

const decodeRejection = Schema.decodeUnknownOption(
  Schema.fromJsonString(IntentRejection),
);

const decodePromotion = Schema.decodeUnknownOption(
  Schema.fromJsonString(IntentPromotion),
);
/** An intent row as the side-quest duplicate rule reads it (findings loop F8b). */
interface KnownIntentRow {
  readonly id: string;
  readonly question: string;
  readonly status: IntentStatus;
  readonly promotion: string | null;
  readonly rejection: string | null;
}

/** An intent of the goal that already asks a question, or that a draft became (F8b). */
const knownIntent = (row: KnownIntentRow) => ({
  intentId: row.id,
  question: row.question,
  status: row.status,
  promotion:
    row.promotion === null
      ? null
      : Option.getOrNull(decodePromotion(row.promotion)),
  rejection:
    row.rejection === null
      ? null
      : Option.getOrNull(decodeRejection(row.rejection)),
});
type KnownIntent = ReturnType<typeof knownIntent>;

const decodeWorkers = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(IntentWorker)),
);
const decodeFallbackRan = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ index: Schema.Int, worker: IntentWorker }),
  ),
);
const decodeRefusedWorkers = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(RefusedWorker)),
);
const decodeClosure = Schema.decodeUnknownOption(
  Schema.fromJsonString(IntentClosure),
);

/** One anchor link, selected beside the intents it belongs to. */
const IntentAnchorRow = Schema.Struct({
  intent_id: Schema.String,
  observation_id: Schema.String,
});

/**
 * The columns {@link IntentRowSchema} names. The attempt count is a correlated subquery for
 * the reason {@link goalSelect}'s counts are: one table counted once, no row multiplication.
 * The dimension join is `LEFT`, because most intents address none.
 */
const intentSelect = `SELECT intents.id AS id, intents.goal_id AS goal_id,
    intents.target_id AS target_id, intents.question AS question,
    intents.status AS status, intents.created_at AS created_at,
    intents.claimed_by_attempt_id AS claimed_by_attempt_id,
    intents.suggested_instance_id AS suggested_instance_id,
    intents.suggested_model AS suggested_model,
    intents.suggested_model_options AS suggested_model_options,
    dimensions.observation_id AS dimension_observation_id,
    dimensions.position AS dimension_position,
    (SELECT COUNT(*) FROM attempts WHERE attempts.intent_id = intents.id) AS attempt_count,
    intents.promotion AS promotion, intents.workers AS workers,
    intents.closure AS closure, intents.rejection AS rejection,
    intents.suggested_workers AS suggested_workers, intents.chain_run AS chain_run,
    intents.chain_next AS chain_next, intents.completed_at AS completed_at,
    (SELECT json_object('index', ran.chain_index, 'worker', json(ran.worker))
       FROM attempts AS ran
      WHERE ran.intent_id = intents.id AND ran.chain_run = intents.chain_run
        AND ran.start_refusal IS NULL AND ran.chain_index IS NOT NULL
        AND json_extract(ran.worker, '$.from') = 'fallback'
      ORDER BY ran.started_at DESC, ran.id DESC LIMIT 1) AS fallback_ran,
    ${LEFT_BY_REFUSAL_SQL} AS refused_workers,
    (SELECT json_group_array(skill_name) FROM (
       SELECT skill_name FROM intent_skills
       WHERE intent_skills.intent_id = intents.id ORDER BY position
     )) AS worker_skills,
    intents.kind AS kind, intents.statement AS statement,
    (SELECT json_group_array(json_object('kind', kind, 'text', text)) FROM (
       SELECT kind, text FROM finding_intent_markers
       WHERE finding_intent_markers.intent_id = intents.id ORDER BY position
     )) AS markers,
    (SELECT json_group_array(exploration_intent_id) FROM (
       SELECT exploration_intent_id FROM finding_intent_links
       WHERE finding_intent_links.finding_intent_id = intents.id ORDER BY position
     )) AS linked_intent_ids
  FROM intents
  LEFT JOIN observation_dimensions AS dimensions
    ON dimensions.id = intents.addresses_dimension`;

const toStoredIntent = (
  row: typeof IntentRowSchema.Type,
  anchors: readonly string[],
): StoredIntent => ({
  intentId: row.id,
  goalId: row.goal_id,
  targetId: row.target_id,
  question: row.question,
  status: row.status,
  anchoredTo: anchors,
  addressesDimension:
    row.dimension_observation_id === null || row.dimension_position === null
      ? null
      : dimensionAddress(row.dimension_observation_id, row.dimension_position),
  createdAt: row.created_at,
  claimedByAttemptId: row.claimed_by_attempt_id,
  suggestion: {
    instanceId: row.suggested_instance_id,
    model: row.suggested_model,
    modelOptions: row.suggested_model_options,
  },
  attemptCount: row.attempt_count,
  // Lenient on purpose: display facts this build wrote; an intent whose promotion note no
  // longer decodes is still an intent a worker can run.
  promotion:
    row.promotion === null
      ? null
      : Option.getOrNull(decodePromotion(row.promotion)),
  workers:
    row.workers === null
      ? []
      : Option.getOrElse(decodeWorkers(row.workers), () => []),
  closure:
    row.closure === null ? null : Option.getOrNull(decodeClosure(row.closure)),
  rejection:
    row.rejection === null
      ? null
      : Option.getOrNull(decodeRejection(row.rejection)),
  suggestedWorkers:
    row.suggested_workers === null
      ? []
      : Option.getOrElse(decodeWorkers(row.suggested_workers), () => []),
  chainRun: row.chain_run,
  fallbackRan:
    row.fallback_ran === null
      ? null
      : Option.getOrNull(decodeFallbackRan(row.fallback_ran)),
  refusedWorkers:
    row.refused_workers === null
      ? []
      : Option.getOrElse(decodeRefusedWorkers(row.refused_workers), () => []),
  chainNext: row.chain_next,
  completedAt: row.completed_at,
  workerSkills: row.worker_skills,
  kind: row.kind,
  statement: row.statement,
  markers: withMarkerIds(row.markers),
  linkedIntentIds: row.linked_intent_ids,
});

/**
 * How an attempt row is stored.
 *
 * `status` is a plain string rather than a literal union for the same reason
 * `record_format` is: an unrecognised value has to be reportable against the row that
 * holds it, and an adopted database is not something we get to assume about.
 */
const AttemptRow = Schema.Struct({
  id: Schema.String,
  intent_id: Schema.String,
  target_id: Schema.String,
  worker_id: Schema.String,
  harness_session_id: Schema.NullOr(Schema.String),
  /**
   * The configured harness this attempt is pinned to. `null` before migration `0014`.
   *
   * Nullable rather than defaulted, because a row written when there was one harness does
   * not record which, and filling in a guess would be inventing provenance. Everything
   * that reads it — the API, and `recovery/harnessStatus.ts` — treats `null` as unknown.
   */
  harness_instance_id: Schema.NullOr(Schema.String),
  provider_id: Schema.String,
  model_id: Schema.String,
  /**
   * What was dispatched of the model, as canonical JSON. `null` before migration `0015`.
   *
   * Kept as the stored text rather than decoded here, like `record_format` and for the
   * same reason: this schema's job is to say what the column holds, and an adopted
   * database with something unexpected in it has to be reportable *against the row*
   * rather than failing the read of every attempt beside it.
   */
  model_options: Schema.NullOr(Schema.String),
  status: Schema.String,
  started_at: Schema.Finite,
  ended_at: Schema.NullOr(Schema.Finite),
  write_fence: Schema.Int,
  recovery_disposition: Schema.NullOr(Schema.String),
  recovered_at: Schema.NullOr(Schema.Finite),
  replaces_attempt_id: Schema.NullOr(Schema.String),
  /** Its place in a worker chain (goal-loop slice 5a, migration 0009); `null` outside one. */
  chain_run: Schema.NullOr(Schema.Int),
  chain_index: Schema.NullOr(Schema.Int),
  /** The chain worker it ran as, JSON (`IntentWorker`). */
  worker: Schema.NullOr(Schema.String),
  handoff_state: Schema.NullOr(Schema.String),
  handoff_summary: Schema.NullOr(Schema.String),
  handoff_reason: Schema.NullOr(Schema.String),
  /** Set when the operator stopped it with Stop worker…. */
  stopped_at: Schema.NullOr(Schema.Finite),
  stop_reason: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  resumed_from: Schema.NullOr(Schema.String),
  /** Why a start whose row was written never ran (fix 2, M-1); `null` for one that ran. */
  start_refusal: Schema.NullOr(Schema.String),
  /**
   * The worker definition it ran as (goal-loop slice 5b, migration 0010), like its harness
   * and model: Resume in another worker… may run a chain worker as another definition.
   */
  definition_id: Schema.NullOr(Schema.String),
  /** The goal loop started it by itself (goal-loop slice 6c, migration 0014): 0 or 1. */
  started_automatically: Schema.Int,
  /** Who stopped it (0014): `operator`, `planner`, or null when nobody did. */
  stopped_by: Schema.NullOr(Schema.String),
  /** The planner's stop message to the worker (0014), for a planner's stop only. */
  stop_message: Schema.NullOr(Schema.String),
  stop_round_id: Schema.NullOr(Schema.String),
  stop_message_id: Schema.NullOr(Schema.String),
  /**
   * The attempt's own working folder (goal port W1, migration 0018): the session's cwd,
   * `<workspace>/attempts/<attempt-id>/`. Null before W1, and for a target without a folder
   * of its own, whose attempts run in the server's workspace root.
   */
  folder: Schema.NullOr(Schema.String),
  /**
   * The wind-down (slice 6d, migration 0024): when the attempt was asked to wind down, why,
   * and the full message it was sent; when the window ran out and it was force-stopped; and
   * the tool call in flight at that moment, an uncertain outcome.
   */
  wind_down_at: Schema.NullOr(Schema.Finite),
  wind_down_why: Schema.NullOr(Schema.String),
  wind_down_message: Schema.NullOr(Schema.String),
  force_stopped_at: Schema.NullOr(Schema.Finite),
  /** Every tool call in flight at a force-stop or a server stop, one per line. */
  uncertain_call: Schema.NullOr(Schema.String),
  /**
   * How its run ended once asked (bug-forge B fix 1, migration 0025): `answered`,
   * `force_stopped`, `stopped`, `server_stopped` or `lost`; null while it runs.
   */
  wind_down_end: Schema.NullOr(WindDownEnd),
  /** Its tool calls without a result while it winds down, one per line (0025). */
  wind_down_open_calls: Schema.NullOr(Schema.String),
  /** The harness's answer when it would not take the wind-down request (0025). */
  wind_down_refused: Schema.NullOr(Schema.String),
  /**
   * The worker's own end (bug-forge C3, migration 0028, `end_attempt`): when, its verdict —
   * null for a wind-down's end without one — its reason, its handoff summary (null only for
   * a positive verdict) and the call's operation id.
   */
  end_at: Schema.NullOr(Schema.Finite),
  end_verdict: Schema.NullOr(
    Schema.Literals(["positive", "negative", "inconclusive"]),
  ),
  end_reason: Schema.NullOr(Schema.String),
  end_summary: Schema.NullOr(Schema.String),
  end_operation_id: Schema.NullOr(Schema.String),
  /**
   * Why an inconclusive verdict is inconclusive (findings loop F1, migration 0031). Null for
   * any other end, and for an inconclusive one made before it.
   */
  end_inconclusive_reason: Schema.NullOr(InconclusiveReason),
  /**
   * The result its worker gave beside the verdict (findings loop F5, migration 0036), and
   * what it saw of each declared marker, as JSON. Null for an exploration intent's attempt,
   * and for any end before results existed.
   */
  end_result: Schema.NullOr(Schema.String),
  end_marker_results: Schema.NullOr(Schema.String),
  /**
   * The attempt whose harness session this one reopened (bug-forge C4, migration 0029): same
   * session id and folder, its own id, credential and endpoint. Null for one that opened its
   * own session.
   */
  continues_attempt_id: Schema.NullOr(Schema.String),
  /** Why a reopen it tried fell back to a fresh session (0029); null when it did not. */
  reopen_refused: Schema.NullOr(Schema.String),
  /**
   * The target's facts revision its system prompt was rendered from (findings loop F2,
   * migration 0033): the one current when it started, or the one of the attempt it resumes.
   * Null for an attempt started before facts existed.
   */
  facts_revision: Schema.NullOr(Schema.Int),
  /**
   * The goal's compaction settings as they stood when it started (findings loop PC,
   * migration 0037): whether bit re-sends its state after a compaction (0 or 1), and the
   * number of compactions after which it is asked to hand off. Stamped once, so a change to
   * the goal's settings never reaches a running attempt. Null for one started before them.
   */
  compaction_resend: Schema.NullOr(Schema.Int),
  compaction_handoff_after: Schema.NullOr(Schema.Int),
  /**
   * The target's constraint revision its system prompt was built at (surface tree ST3b-2,
   * migration 0042); what it was given is in `attempt_constraints`. Null for an attempt
   * started before constraints existed.
   */
  constraints_revision: Schema.NullOr(Schema.Int),
  /**
   * The constraint an end `constraint_prohibited` named (0042). It stays when the operator
   * deletes the constraint: the row then names one that no longer exists.
   */
  end_constraint_id: Schema.NullOr(Schema.String),
  /**
   * The fact a disagreeing end did not mark because its words had changed since the facts
   * revision the attempt was told (0048; ST4b, RV2-L1): the end disagreed with an earlier
   * version. Null otherwise.
   */
  end_outdated_fact_id: Schema.NullOr(Schema.String),
  /**
   * When its chain parked it (findings loop F6c, migration 0055): its turn ended while a
   * report of its intent was in flight, or settled with its verdict undelivered. It **is
   * parked** while this is set and it still holds its intent's claim (`isParked`).
   */
  parked_at: Schema.NullOr(Schema.Finite),
  /** Its answers a safety filter stopped (round workerfb1, migration 0072), oldest first. */
  safety_stops: SafetyStopsJson,
  /** Whether its model refused, once somebody said (0072): `attemptChecks.ts`. */
  checked: Schema.NullOr(StageCheckJson),
});
export type AttemptRow = typeof AttemptRow.Type;

/** Derived like {@link observationColumns}, and for the same reason. */
const attemptColumns = Object.keys(AttemptRow.fields).join(", ");

/**
 * The same columns, qualified, for the one statement that joins `attempts` to `intents`.
 *
 * Derived from the same schema rather than written out, like {@link attemptColumns}: an
 * unqualified `id` in a join against a table that also has one is ambiguous, and a hand
 * written list is a list that stops matching the row schema.
 */
const attemptColumnsQualified = Object.keys(AttemptRow.fields)
  .map((column) => `attempts.${column}`)
  .join(", ");

/**
 * How a planner round row is stored.
 *
 * `status` and `disposition` **are** decoded through their literal vocabularies, which is
 * the opposite choice to {@link AttemptRow.status} and deliberate for the reason
 * {@link GoalRow} gives: an attempt's status vocabulary is one an adopted database might
 * have extended, while `planner_rounds` was created by migration `0018` in this build and
 * nothing but this store has ever written to it. A value outside the set is corruption,
 * and corruption belongs in a typed error naming the row rather than in a string the rest
 * of the program has to distrust.
 *
 * The four harness columns are nullable because a round row exists before its session
 * does: the row is what the credential is minted against, and the credential is minted
 * before the session is prompted. A round that never reached a harness holds nulls, which
 * is the honest record rather than a hole.
 */
const RoundRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  target_id: Schema.String,
  status: Schema.Literals([
    "running",
    "settled",
    "uncertain",
    "interrupted",
  ] as const satisfies readonly RoundStatus[]),
  write_fence: Schema.Int,
  harness_session_id: Schema.NullOr(Schema.String),
  harness_instance_id: Schema.NullOr(Schema.String),
  provider_id: Schema.NullOr(Schema.String),
  model_id: Schema.NullOr(Schema.String),
  started_at_sequence: Schema.Int,
  budget: Schema.Int,
  disposition: Schema.NullOr(
    Schema.Literals([
      "actionable",
      "waiting",
      "no_useful_next_action",
      "objective_met",
      "ruled_out",
      "goal_paused",
    ] as const satisfies readonly RoundDisposition[]),
  ),
  disposition_rationale: Schema.NullOr(Schema.String),
  pause_agent: Schema.NullOr(PausingAgent),
  pause_constraint_id: Schema.NullOr(Schema.String),
  started_at: Schema.Finite,
  ended_at: Schema.NullOr(Schema.Finite),
  chain: Schema.NullOr(Schema.String),
  nothing_new: Schema.NullOr(Schema.Int),
  nothing_new_streak: Schema.Int,
  ended_at_sequence: Schema.NullOr(Schema.Int),
  /** What started it (goal-loop slice 6c, migration 0014); null before. */
  started_by: Schema.NullOr(
    Schema.Literals([
      "plan_next",
      "goal_agent",
      "heartbeat",
      "intent_completed",
    ] as const satisfies readonly RoundTrigger[]),
  ),
  /** The intents whose outcome started it, JSON. */
  started_for: Schema.NullOr(Schema.String),
  nothing_new_in_flight: Schema.Int,
  not_checked: Schema.Int,
  stopped: Schema.NullOr(RoundStopJson),
  /** Not columns: read from the pause this round made ({@link roundColumns}). */
  paused_goal: Schema.Int,
  pause_constraint_rule: Schema.NullOr(Schema.String),
});

/** What {@link RoundRow} reads that is no column of `planner_rounds`. */
const roundDerived: Readonly<Record<string, string>> = {
  paused_goal: `EXISTS (SELECT 1 FROM goal_pauses
    WHERE goal_pauses.round_id = planner_rounds.id)`,
  pause_constraint_rule: `COALESCE(
    (SELECT goal_pauses.constraint_rule FROM goal_pauses
      WHERE goal_pauses.round_id = planner_rounds.id),
    (SELECT constraints.rule FROM constraints
      WHERE constraints.id = planner_rounds.pause_constraint_id))`,
};

/** A round's `started_for`, read leniently: anything but a list of strings is none. */
const startedForOf = (raw: string | null): readonly string[] => {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
};

/** Derived like {@link attemptColumns}, and for the same reason. */
const roundColumns = Object.keys(RoundRow.fields)
  .map((name) =>
    roundDerived[name] === undefined
      ? name
      : `${roundDerived[name]} AS ${name}`,
  )
  .join(", ");

const toStoredRound = (row: typeof RoundRow.Type): StoredRound => ({
  roundId: row.id,
  goalId: row.goal_id,
  targetId: row.target_id,
  status: row.status,
  writeFence: row.write_fence,
  harnessSessionId: row.harness_session_id,
  harnessInstanceId: row.harness_instance_id,
  providerId: row.provider_id,
  modelId: row.model_id,
  startedAtSequence: row.started_at_sequence,
  budget: row.budget,
  chain:
    row.chain === null ? null : Option.getOrNull(decodeRoundChain(row.chain)),
  nothingNew: row.nothing_new === null ? null : row.nothing_new === 1,
  nothingNewStreak: row.nothing_new_streak,
  nothingNewInFlight: row.nothing_new_in_flight === 1,
  notChecked: row.not_checked === 1,
  stopped: row.stopped,
  endedAtSequence: row.ended_at_sequence,
  startedBy: row.started_by,
  startedFor: startedForOf(row.started_for),
  disposition: row.disposition,
  dispositionRationale: row.disposition_rationale,
  pauseConstraintId: row.pause_constraint_id,
  pauseConstraintRule: row.pause_constraint_rule,
  pauseAgent: row.pause_agent,
  pausedGoal: row.paused_goal === 1,
  startedAt: row.started_at,
  endedAt: row.ended_at,
});

/**
 * One attempt's dispatched options, in the one order they are ever stored in.
 *
 * Sorted by id, so the same two choices are the same bytes however the descriptors
 * happened to be ordered when they were resolved — which makes "did these two attempts
 * run the same way" a comparison rather than a parse. Empty becomes `null`, because an
 * empty list would claim an opinion exactly as it would on the wire.
 *
 * The column and the `attempt.started` payload are both written from this, so the event
 * log and the row cannot disagree about what ran.
 */
const canonicalModelOptions = (
  options: readonly ModelOptionSelection[] | null,
): readonly ModelOptionSelection[] | null =>
  options === null || options.length === 0
    ? null
    : [...options].sort((left, right) => left.id.localeCompare(right.id));

/**
 * One durable record of what the harness said about an attempt and what we did.
 *
 * Identity is the whole reconciliation state — attempt, harness answer, prior status,
 * resulting status, disposition and both fence values (migration `0006`). Repeating the
 * *same* state increments `times`; a state that differs in any of those is its own row.
 * That is what keeps a `settled` pass and a later `already_final` pass apart even when
 * they share an observed and a resulting status, which the original three-column key
 * could not: the second would have landed on the first row and left a disposition that
 * contradicted both its own detail text and what the caller was told.
 */
const AttemptRecoveryRow = Schema.Struct({
  attempt_id: Schema.String,
  observed_status: Schema.String,
  prior_status: Schema.String,
  resulting_status: Schema.String,
  disposition: Schema.String,
  detail: Schema.String,
  harness_session_id: Schema.NullOr(Schema.String),
  fence_before: Schema.Int,
  fence_after: Schema.Int,
  observations_at_recovery: Schema.Int,
  first_reconciled_at: Schema.Finite,
  last_reconciled_at: Schema.Finite,
  times: Schema.Int,
});
export type AttemptRecoveryRow = typeof AttemptRecoveryRow.Type;

const recoveryColumns = Object.keys(AttemptRecoveryRow.fields).join(", ");

const RecentRecoveryRow = Schema.Struct({
  attempt_id: Schema.String,
  intent_id: Schema.String,
  goal_id: Schema.NullOr(Schema.String),
  status: Schema.String,
  disposition: Schema.String,
  observed_status: Schema.String,
  detail: Schema.String,
  last_reconciled_at: Schema.Finite,
});

/**
 * One recorded untested dimension, as a row with its own identity (migration `0008`).
 *
 * `id` is opaque on purpose. It is not derived from `(observation_id, position)`,
 * because an id that encoded the position would make position the identity again and
 * the table would be decoration — the whole reason for it is that a dimension's identity
 * stops depending on where it sits (DECISIONS.md §17, "dimensions become rows").
 *
 * The observation's `untested_dimensions` JSON column still holds the same sentences.
 * The two cannot disagree: the rows are written from the list inside the same
 * transaction as the observation, and nothing updates an observation afterwards. The
 * column is that observation's own immutable record of what it declared; these rows are
 * the addressable identities derived from it.
 */
const StoredDimensionRow = Schema.Struct({
  id: Schema.String,
  observation_id: Schema.String,
  position: Schema.Int,
  text: Schema.String,
  created_at: Schema.Finite,
  node_id: Schema.NullOr(Schema.String),
});

/**
 * A dimension, with the **wire alias** a briefing prints for it.
 *
 * The alias is `<observationId>#u<position>` and is derived here rather than stored:
 * storing it would be a second spelling of the same two columns. It is what a worker
 * copies, and the write boundary resolves it back to {@link StoredDimension.dimensionId}.
 */
/**
 * The host a node path is on (encv): its first word, or its second when the first is a
 * method, up to the first `/` — `GET shop.test:80/cart query: ref` is on `shop.test:80`.
 */
export const pathHost = (path: string): string => {
  const words = path.trim().split(/\s+/);
  const first = words[0] ?? "";
  const word =
    /^[A-Z]+$/.test(first) && words.length > 1 ? (words[1] ?? "") : first;
  return word.split("/")[0] ?? "";
};

export interface StoredDimension {
  readonly dimensionId: string;
  readonly observationId: string;
  readonly position: number;
  readonly text: string;
  readonly address: string;
  /** The path of the node its worker said it is about (encv), when it named one. */
  readonly about?: string | undefined;
}

/**
 * One recorded "this observation took on that earlier dimension" link.
 *
 * The foreign key is the dimension's id now, not a parsed position. `address` is kept
 * verbatim as submitted so the stored link reads the way the briefing printed it;
 * which observation and position it resolved to are the dimension row's own columns,
 * read back through a join rather than duplicated here.
 */
const DimensionLinkRow = Schema.Struct({
  observation_id: Schema.String,
  dimension_id: Schema.String,
  address: Schema.String,
  created_at: Schema.Finite,
  addressing_sequence: Schema.Int,
  addressing_outcome: Schema.Literals(["positive", "negative", "inconclusive"]),
  addressing_inconclusive_reason: Schema.NullOr(InconclusiveReason),
});

export interface DimensionLink {
  /** The later observation that addressed the dimension. */
  readonly observationId: string;
  /** The dimension row it addressed. */
  readonly dimensionId: string;
  /** The alias exactly as the worker submitted it. */
  readonly address: string;
  /**
   * The addressing observation's own sequence and outcome, from the same join.
   *
   * Carried on the link rather than looked up by the reader, because since the
   * same-intent rule relaxed (migration `0009`) the addressing observation may belong to
   * a *sibling* intent and so may not be among the rows a briefing for this intent
   * holds. A reader that resolved the addresser against its own list would silently drop
   * exactly the link the relaxation exists to allow — and would report the question as
   * untouched.
   */
  readonly addressingSequence: number;
  readonly addressingOutcome: "positive" | "negative" | "inconclusive";
  /** Why that outcome is inconclusive (findings loop F1), or null when it names none. */
  readonly addressingInconclusiveReason: InconclusiveReason | null;
}

/**
 * One intent's declaration that it addresses a dimension, with its work's state.
 *
 * Named `*Row` because it is a store shape, not the contract's {@link
 * DimensionSchedule}: the briefing turns `attemptsOpen` — a count — into the boolean a
 * reader needs, and that derivation belongs where the state is derived.
 */
/** One asset as stored, in the shape the table holds. */
export interface StoredAsset {
  readonly id: string;
  readonly target_id: string;
  readonly kind: string;
  readonly identity: string;
  readonly host: string;
  readonly port: number;
  readonly scheme: string | null;
  readonly method: string | null;
  readonly path: string | null;
  readonly first_seen_at: number;
}

/**
 * One asset with the provenance aggregate a reader shows beside it.
 *
 * The asset's own columns, plus what `asset_discoveries` says about how it came to be
 * known. The three nullable fields are nullable because an asset need not have been
 * *discovered*: `recordAsset` always writes a discovery in the same transaction, but
 * `importAsset` never writes one at all (D14), so an imported host reads as zero
 * discoveries and no attempt until a worker finds it. Reported as it is rather than
 * refused or filled in.
 */
export interface StoredAssetWithProvenance extends StoredAsset {
  readonly discoveries: number;
  readonly first_attempt_id: string | null;
  readonly first_intent_id: string | null;
  readonly last_discovered_at: number | null;
  /** How many import operations recorded it (D14). Zero for a worker's own discovery. */
  readonly imports: number;
  /** The program page it was first read off, or null if it was never imported. */
  readonly first_source_url: string | null;
}

/**
 * One recorded import of an asset, which a merge never overwrites.
 *
 * {@link StoredAssetDiscovery}'s sibling, and the fields that differ are the reason there
 * are two tables (D14): a discovery names the intent and attempt that found the asset, an
 * import names the page it was read off. Neither shape has the other's fields, so no
 * reader has to ask whether this row's attempt is missing or merely null.
 */
export interface StoredAssetImport {
  readonly asset_id: string;
  readonly operation_id: string;
  readonly caller_scope: string;
  /** The program page this asset was read off. */
  readonly source_url: string;
  /** The submission verbatim, before normalisation — `discovered_as`' sibling. */
  readonly imported_as: string;
  readonly note: string;
  readonly imported_at: number;
}

/** One recorded discovery of an asset, which a merge never overwrites. */
export interface StoredAssetDiscovery {
  readonly asset_id: string;
  readonly operation_id: string;
  readonly caller_scope: string;
  readonly intent_id: string;
  readonly attempt_id: string;
  readonly discovered_as: string;
  readonly note: string;
  readonly discovered_at: number;
}

export interface DimensionScheduleRow {
  readonly dimensionId: string;
  readonly intentId: string;
  readonly question: string;
  readonly attemptsTotal: number;
  readonly attemptsOpen: number;
}

/**
 * Turns one row into the contract's observation union.
 *
 * A row whose columns contradict its `record_format` is reported, not repaired. There is
 * no fallback that invents a `setup` for a summary row or a `conditions` for a case-based
 * one, because either would be a lie about what was recorded.
 */
const toObservation = (
  row: StoredObservationRow,
): Effect.Effect<Observation, StoredRowError> => {
  const provenance: ObservationProvenance = {
    targetId: row.target_id,
    intentId: row.intent_id,
    attemptId: row.attempt_id,
    harnessSessionId: row.harness_session_id,
    workerId: row.worker_id,
    recordedAt: row.recorded_at,
  };
  const common = {
    observationId: row.id,
    sequence: row.sequence,
    testedClaim: row.tested_claim,
    outcome: row.outcome,
    ...(row.inconclusive_reason === null
      ? {}
      : { inconclusiveReason: row.inconclusive_reason }),
    resultLine: row.result_line,
    interpretation: row.interpretation,
    limitations: row.limitations,
    untestedDimensions: row.untested_dimensions,
    provenance,
  };
  const malformed = (detail: string) =>
    Effect.fail(
      new StoredRowError({
        table: "observations",
        rowId: row.id,
        detail,
        cause: { recordFormat: row.record_format },
      }),
    );

  if (row.record_format === STORED_FORMAT.caseBased) {
    if (row.setup === null || row.cases === null) {
      return malformed("a case-based row is missing its setup or cases");
    }
    return Effect.succeed({
      _tag: "caseBased",
      ...common,
      setup: row.setup,
      cases: row.cases,
    });
  }
  if (row.record_format === STORED_FORMAT.summary) {
    if (
      row.summary_conditions === null ||
      row.summary_observed_behavior === null ||
      row.summary_evidence_refs === null
    ) {
      return malformed("a summary row is missing its summary columns");
    }
    return Effect.succeed({
      _tag: "summary",
      ...common,
      conditions: row.summary_conditions,
      observedBehavior: row.summary_observed_behavior,
      evidenceRefs: row.summary_evidence_refs,
    });
  }
  return malformed(`unknown observation record format ${row.record_format}`);
};

/** A decode failure against a known table and row. */
const storedRow =
  (table: string, rowId: string) =>
  (cause: { readonly message: string }): StoredRowError =>
    new StoredRowError({ table, rowId, detail: cause.message, cause });

/**
 * One observation linked to an asset, as a reader of the asset sees it (goal port G1): the
 * relation, the observation's outcome and claim, and where it lives (intent and goal).
 */
/**
 * How many observations per asset and relation an asset read carries (goal port G2, G1
 * review L5): the newest this many tested and this many used, the rest counted.
 */
export const ASSET_OBSERVATIONS_BOUND = 5;

/**
 * One asset's linked observations as `assetObservations` reads them: the newest
 * {@link ASSET_OBSERVATIONS_BOUND} per relation, newest first, and how many each relation
 * holds in all.
 */
export interface AssetObservations {
  readonly refs: readonly AssetObservationRef[];
  readonly tested: number;
  readonly used: number;
}

export interface AssetObservationRef {
  readonly observationId: string;
  readonly relation: "tested" | "used";
  readonly outcome: ObservationOutcome;
  /** Why that outcome is inconclusive (findings loop F1), or null when it names none. */
  readonly inconclusiveReason: InconclusiveReason | null;
  /** Its worker's model refused part of the test, so it counts for nothing. */
  readonly workerRefused?: true | undefined;
  readonly testedClaim: string;
  /** The worker's one-line result (thin briefing 1), or null for an older observation. */
  readonly resultLine: string | null;
  readonly intentId: string;
  readonly goalId: string;
  readonly sequence: number;
  readonly recordedAt: number;
}

/**
 * How much of each thing one target's file holds.
 *
 * Every field is named after the table it counts, and there is a field for each table the
 * hunt chain creates that an operator would recognise as content. Nothing here is a
 * derived or interpreted figure: the UI's own vocabulary ("hunts", "findings") is a
 * naming question the flow that designs those screens settles, and a count invented to
 * match a label the schema does not have would be the first lie on the first screen that
 * claims to show real numbers.
 *
 * `unsettledAttempts` is the one count that is a predicate rather than a table: attempts
 * still `running` or `uncertain`, which is what recovery works on and the only one of
 * these numbers that can go *down*.
 */
export interface StoredCounts {
  readonly goals: number;
  readonly intents: number;
  readonly attempts: number;
  readonly unsettledAttempts: number;
  readonly observations: number;
  readonly assets: number;
  readonly events: number;
}

const makeStore = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Both layer constructors wait for the schema before publishing the service.
  // A failed migration fails layer acquisition instead of exposing a partial store.
  const applied = yield* migrate;
  if (applied.length > 0) {
    yield* Effect.logInfo(
      `applied migrations: ${applied.map(([id, name]) => `${id}_${name}`).join(", ")}`,
    );
  }

  const selectAttemptById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AttemptRow,
    execute: (id) =>
      sql.unsafe(`SELECT ${attemptColumns} FROM attempts WHERE id = ?`, [id]),
  });

  /** Reads one attempt inside whatever transaction is in force, or reports the row. */
  const attemptOrFail = Effect.fnUntraced(function* (attemptId: string) {
    const row = yield* selectAttemptById(attemptId).pipe(
      Effect.mapError((error) =>
        error._tag === "SqlError"
          ? asDatabaseError("query")(error)
          : storedRow("attempts", attemptId)(error),
      ),
    );
    return Option.getOrUndefined(row);
  });

  /**
   * Gives a claimed intent back, and says what it became. **One statement.**
   *
   * The destination is the settlement rule (`contracts/intent.ts`, {@link IntentStatus}):
   * `answered` only when the attempt `succeeded` **and** at least one observation exists
   * under the intent, otherwise `open`. A `failed`, `interrupted` or `uncertain` attempt
   * never reaches `answered`, because a run that did not finish saying what it found is an
   * absence of evidence and `answered` is the one status that asserts evidence. The
   * observation test is a subquery in the same `UPDATE`, so the answer cannot be decided
   * on a count that is stale by the time it is written.
   *
   * The `WHERE` is the safety: it matches only an intent that is `claimed` **and** (when
   * `heldBy` is given) claimed by that attempt. So a settlement that fires for an attempt
   * that never held the claim — a replacement attempt opened beside an intent that is
   * `open`, a refinement of an `uncertain` attempt whose claim was released long ago, a
   * refused run's cleanup arriving after another run took the intent — changes nothing,
   * rather than freeing a claim somebody else holds.
   *
   * Transaction-local by use: {@link settleAttempt} and {@link recordRecovery} call it
   * inside their own transaction so a settled attempt and a released intent commit
   * together or not at all. Returns whether a row changed.
   */
  const releaseClaim = Effect.fnUntraced(function* (
    intentId: string,
    settledStatus: string,
    heldBy: string | null,
  ) {
    // An attempt of a worker chain keeps the claim when it settles (goal-loop slice 5a): what
    // happens next — a positive outcome, a handoff to the next worker, the end of the chain,
    // or the intent going back to open after a stop — is the chain's to decide, and it may
    // need the harness (a handoff summary) first. The chain runs right after this commits,
    // or, after a crash, from the startup sweep (`run/workerChain.ts`).
    if (heldBy !== null) {
      const chained = yield* sql<{ chain_run: number | null }>`SELECT chain_run
        FROM attempts WHERE id = ${heldBy}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      if (chained[0]?.chain_run !== null && chained[0] !== undefined) {
        return false;
      }
    }
    const now = yield* Clock.currentTimeMillis;
    // Outside a chain (an attempt seeded directly, a refused start's give-back) the rule is
    // a chain of one: a `succeeded` attempt with observations under the intent completes it
    // with the derived outcome; anything else returns it to `open`.
    // A finding intent completed Positive here stores **no finding**: a finding is stored
    // only when a report of it is accepted (`reportStore.ts`, findings loop F6b-1). Only
    // fixtures and spikes reach this path — the supervisor starts every attempt in a chain.
    const released = yield* sql<{ id: string }>`UPDATE intents
      SET status = CASE
            WHEN ${settledStatus} = 'succeeded' AND EXISTS (
              SELECT 1 FROM counted_observations AS observations WHERE observations.intent_id = intents.id)
            THEN CASE
              WHEN EXISTS (SELECT 1 FROM counted_observations AS observations
                            WHERE observations.intent_id = intents.id
                              AND observations.outcome = 'positive')
                THEN 'completed_positive'
              WHEN EXISTS (SELECT 1 FROM counted_observations AS observations
                            WHERE observations.intent_id = intents.id
                              AND observations.outcome = 'inconclusive')
                THEN 'completed_inconclusive'
              ELSE 'completed_negative' END
            ELSE 'open' END,
          completed_at = CASE
            WHEN ${settledStatus} = 'succeeded' AND EXISTS (
              SELECT 1 FROM counted_observations AS observations WHERE observations.intent_id = intents.id)
            THEN ${now} ELSE NULL END,
          claimed_by_attempt_id = NULL, chain_next = NULL
      WHERE id = ${intentId} AND status = 'claimed'
        AND (${heldBy} IS NULL OR claimed_by_attempt_id = ${heldBy})
      RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
    return released.length > 0;
  });

  /**
   * The compaction settings an attempt of this intent is stamped with at its start (findings
   * loop PC): its goal's, as they stand now. A goal whose stored record predates them — or
   * cannot be read — gives the built-in ones, as the settings schema's own default does.
   */
  const compactionSettingsOf = (intentId: string) =>
    sql<{ settings: string }>`SELECT goals.settings AS settings FROM goals
        JOIN intents ON intents.goal_id = goals.id
        WHERE intents.id = ${intentId}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
      Effect.map((rows) => {
        const built = builtInCompaction();
        try {
          const stored = (
            JSON.parse(rows[0]?.settings ?? "{}") as {
              compaction?: { resendState?: unknown; handOffAfter?: unknown };
            }
          ).compaction;
          return {
            resendState:
              typeof stored?.resendState === "boolean"
                ? stored.resendState
                : built.resendState,
            handOffAfter:
              typeof stored?.handOffAfter === "number" &&
              Number.isInteger(stored.handOffAfter) &&
              stored.handOffAfter >= 1
                ? stored.handOffAfter
                : built.handOffAfter,
          };
        } catch {
          return built;
        }
      }),
    );

  /**
   * Creates the goal, intent and attempt a worker will be bound to, and returns the
   * write authority a credential for it must carry.
   *
   * `ON CONFLICT DO NOTHING` keeps re-seeding the same attempt harmless, which is what
   * lets a demo be re-run against an existing database. The fence is read back rather
   * than assumed to be zero, so re-seeding an attempt that recovery has already fenced
   * hands out the *current* authority instead of a superseded one.
   *
   * **`attempt.started` is appended only when a row was really inserted.** The attempt is
   * read before the insert for exactly that reason: re-seeding is idempotent, so an
   * unconditional append would write a second `started` for an attempt that started once,
   * and a reader counting starts would over-count every re-run. Idempotence in the domain
   * table and a duplicate in the log would be the worst of both.
   */
  const seedAttempt = Effect.fn("ObservationStore.seedAttempt")(function* (
    input: SeedInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* attemptOrFail(input.attemptId);
          // Seeded running by a run the operator started, so it has started (bug-forge 5).
          yield* sql`INSERT INTO goals (id, target_id, title, created_at, started_at)
            VALUES (${input.goalId}, ${input.targetId}, ${input.goal}, ${now}, ${now})
            ON CONFLICT(id) DO NOTHING`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
            VALUES (${input.intentId}, ${input.goalId}, ${input.targetId},
                    ${input.question}, ${now})
            ON CONFLICT(id) DO NOTHING`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const modelOptions = canonicalModelOptions(input.modelOptions);
          const definitionId =
            input.definitionId ??
            definitionOfWorker(input.chain?.worker ?? null);
          const compaction = yield* compactionSettingsOf(input.intentId);
          yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              harness_session_id, harness_instance_id, provider_id, model_id,
              model_options, status, started_at, write_fence,
              chain_run, chain_index, worker, resumed_from, definition_id,
              started_automatically, folder, continues_attempt_id, reopen_refused,
              facts_revision, compaction_resend, compaction_handoff_after)
            VALUES (${input.attemptId}, ${input.intentId}, ${input.targetId},
                    ${input.workerId}, ${input.harnessSessionId},
                    ${input.harnessInstanceId},
                    ${input.providerId}, ${input.modelId},
                    ${modelOptions === null ? null : JSON.stringify(modelOptions)},
                    'running', ${now}, 0,
                    ${input.chain?.run ?? null}, ${input.chain?.index ?? null},
                    ${input.chain?.worker ?? null}, ${input.chain?.resumedFrom ?? null},
                    ${definitionId}, ${input.startedAutomatically === true ? 1 : 0},
                    ${input.folder ?? null}, ${input.continuesAttemptId ?? null},
                    ${input.reopenRefused ?? null}, ${input.factsRevision ?? null},
                    ${compaction.resendState ? 1 : 0}, ${compaction.handOffAfter})
            ON CONFLICT(id) DO NOTHING`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const attempt = yield* attemptOrFail(input.attemptId);
          if (
            before === undefined &&
            attempt !== undefined &&
            input.constraints !== undefined
          )
            yield* constraintOperations.writeAttemptConstraints(
              input.attemptId,
              input.constraints,
            );
          if (before === undefined && attempt !== undefined) {
            yield* appendAttemptEvent({
              kind: "attempt.started",
              targetId: input.targetId,
              attemptId: input.attemptId,
              operation: "seed_attempt",
              payload: {
                attemptId: input.attemptId,
                intentId: input.intentId,
                goalId: input.goalId,
                workerId: input.workerId,
                definitionId,
                harnessInstanceId: input.harnessInstanceId,
                providerId: input.providerId,
                modelId: input.modelId,
                modelOptions,
                harnessSessionId: input.harnessSessionId,
                replacesAttemptId: null,
                startedAutomatically: input.startedAutomatically === true,
                operatorPick: input.operatorPick ?? null,
                // bug-forge C4: the session it reopened, or why a reopen fell back.
                continuesAttemptId: input.continuesAttemptId ?? null,
                reopenRefused: input.reopenRefused ?? null,
              },
              recordedAt: now,
            });
          }
          return {
            attemptId: input.attemptId,
            writeFence: attempt?.write_fence ?? 0,
          } satisfies AttemptAuthority;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Records the attempt's terminal status. This says only whether execution finished;
   * it never implies anything about what the test established (DECISIONS.md §15).
   *
   * Guarded to `status = 'running'`. A worker settling its own attempt must not be able
   * to overwrite what reconciliation already decided about it — that would be the
   * terminal-regression this milestone exists to prevent, arriving from the other
   * direction. `changed: false` tells the caller it was already settled, and by what.
   *
   * **`attempt.settled` is appended only when the status actually moved.** `changed:
   * false` means this call wrote nothing, and an event with no domain change behind it
   * would break the one property that makes the log trustworthy. The settlement that did
   * happen already has its own event, written by whoever caused it.
   */
  const settleAttempt = Effect.fn("ObservationStore.settleAttempt")(function* (
    attemptId: string,
    status: AttemptTerminalStatus,
  ) {
    const endedAt = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* attemptOrFail(attemptId);
          if (before === undefined) {
            return {
              requested: status,
              effective: undefined,
              changed: false,
            } satisfies AttemptSettlement;
          }
          if (before.status !== "running") {
            return {
              requested: status,
              effective: before.status as AttemptExecutionStatus,
              changed: false,
            } satisfies AttemptSettlement;
          }
          yield* sql`UPDATE attempts SET status = ${status}, ended_at = ${endedAt}
            WHERE id = ${attemptId} AND status = 'running'`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          // The claim goes back in the same transaction the attempt settles in, so there
          // is no instant at which an attempt has settled and its intent still says it is
          // being worked, or the reverse.
          yield* releaseClaim(before.intent_id, status, attemptId);
          yield* appendAttemptEvent({
            kind: "attempt.settled",
            targetId: before.target_id,
            attemptId,
            operation: "settle_attempt",
            payload: {
              attemptId,
              intentId: before.intent_id,
              harnessSessionId: before.harness_session_id,
              status,
              priorStatus: before.status,
              // Said plainly, because the two writers of this event mean different
              // things: a supervisor that watched the run settle it, or a sweep that
              // found the row afterwards and could only reconcile it.
              settledBy: "supervisor",
              disposition: null,
            },
            recordedAt: endedAt,
          });
          return {
            requested: status,
            effective: status,
            changed: true,
          } satisfies AttemptSettlement;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const bindSessionToAttempt = Effect.fn(
    "ObservationStore.bindSessionToAttempt",
  )(function* (attemptId: string, harnessSessionId: string) {
    yield* sql`UPDATE attempts SET harness_session_id = ${harnessSessionId}
      WHERE id = ${attemptId}`.pipe(Effect.mapError(asDatabaseError("query")));
    return harnessSessionId;
  });

  const findReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: StoredReceipt,
    execute: (key) =>
      sql`SELECT key, request_hash, result FROM command_receipts WHERE key = ${key}`,
  });

  const bumpSequence = SqlSchema.findOne({
    Request: Schema.String,
    Result: SequenceRow,
    execute: (name) =>
      sql`INSERT INTO sequence_cursor (name, value) VALUES (${name}, 1)
        ON CONFLICT(name) DO UPDATE SET value = value + 1
        RETURNING value`,
  });

  /**
   * Decodes a stored receipt's result through the operation's own schema.
   *
   * A replay hands back a value this store already committed, so it has to come back as
   * the type the caller was promised. Decoding rather than casting means a receipt whose
   * stored JSON no longer matches the contract is a {@link StoredRowError} naming the
   * receipt, not a value that type-checks and is wrong.
   */
  const replayResult = <A, I>(
    key: string,
    codec: Schema.Codec<A, I>,
    text: string,
  ): Effect.Effect<A, StoredRowError> =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(text).pipe(
      Effect.mapError(
        (issue) =>
          new StoredRowError({
            table: "command_receipts",
            rowId: key,
            detail: `the stored result no longer matches the contract: ${String(issue)}`,
            cause: issue,
          }),
      ),
    );

  /**
   * Appends one event, allocating its sequence inside the caller's transaction.
   *
   * Transaction-local by contract: it must be yielded from inside a
   * `sql.withTransaction` body, so the sequence bump, the event row and the domain
   * change it describes commit together or not at all. There is no path that writes an
   * event on its own, which is what makes "every event has a domain change behind it"
   * true rather than intended.
   *
   * The three identities are passed separately and never merged (§6). A host-originated
   * mutation passes `null` for all of caller scope, intent and attempt, because it has
   * no attempt — inventing one so the column could be `NOT NULL` would be the conflation
   * the separation exists to prevent.
   */
  const appendEvent = Effect.fnUntraced(function* (input: {
    readonly kind: string;
    readonly targetId: string;
    readonly callerScope: string | null;
    readonly intentId: string | null;
    readonly attemptId: string | null;
    readonly operation: string;
    readonly operationId: string | null;
    readonly subjectId: string;
    readonly payload: unknown;
    readonly recordedAt: number;
  }) {
    const cursor = yield* bumpSequence(EVENT_SEQUENCE_NAME).pipe(
      Effect.mapError(lift("sequence_cursor", EVENT_SEQUENCE_NAME)),
    );
    const sequence = cursor.value;
    const eventId = `evt_${sequence.toString().padStart(6, "0")}`;
    // The operator's opposite of what was decided for them (round yolo1, `yoloStore.ts`).
    yield* markOverruled(sql, input);
    yield* sql`INSERT INTO events (
        id, sequence, target_id, kind, payload, caller_scope, intent_id, attempt_id,
        operation, operation_id, subject_id, recorded_at
      ) VALUES (
        ${eventId}, ${sequence}, ${input.targetId}, ${input.kind},
        ${JSON.stringify(input.payload)}, ${input.callerScope}, ${input.intentId},
        ${input.attemptId}, ${input.operation}, ${input.operationId},
        ${input.subjectId}, ${input.recordedAt}
      )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    return { eventId, sequence };
  });

  /** Goal settings and the target's defaults (`goalSettingsStore.ts`), on this connection. */
  const settingsOperations = yield* makeGoalSettingsOperations({
    appendEvent,
  });
  /** This target's loaded agent set and the retired editor's edits (`agentSetStore.ts`). */
  const agentSetOperations = yield* makeAgentSetOperations({ appendEvent });
  /** This target's stored briefs (`briefSetStore.ts`, bug-forge E). */
  const briefSetOperations = yield* makeBriefSetOperations({ appendEvent });
  /** This target's skills (`skillSetStore.ts`, findings loop F3). */
  const skillSetOperations = yield* makeSkillSetOperations();
  /** Triage reads, runs and the operator's actions (`triageStore.ts`, findings loop F4). */
  const triageOperations = yield* makeTriageOperations({ appendEvent });
  /** A planner round's stages, drafts and suggestions (`chainStore.ts`). */
  const chainOperations = yield* makeChainOperations({ appendEvent });
  /** A goal's planner questions and notes (`plannerChannelsStore.ts`, goal-loop slice 4b). */
  const channelOperations = yield* makePlannerChannelOperations({
    appendEvent,
    roundStages: chainOperations.roundStages,
  });
  /** This target's findings (`findingStore.ts`, findings loop F6a). */
  const findingOperations = yield* makeFindingOperations({ appendEvent });
  /** One intent's worker chain (`workerChainStore.ts`, goal-loop slice 5a). */
  const workerChainOperations = yield* makeWorkerChainOperations({
    appendEvent,
  });
  /** A goal's goal-agent sessions, critical actions and worker messages (slice 6a). */
  const goalSessionOperations = yield* makeGoalSessionOperations({
    appendEvent,
  });
  /** What the goal loop reads and the planner's stops (`goalLoopStore.ts`, slice 6c). */
  const goalLoopOperations = yield* makeGoalLoopOperations({ appendEvent });
  /** Pause's and End's wind-down (`windDownStore.ts`, slice 6d). */
  const windDownOperations = yield* makeWindDownOperations({ appendEvent });
  /** YOLO mode: the switch, what waits and what was decided (`yoloStore.ts`, round yolo1). */
  const yoloOperations = yield* makeYoloOperations({ appendEvent });
  /** Who paused a goal, and why (`goalPauses.ts`, round savepause1). */
  const goalPauseOperations = yield* makeGoalPauseOperations;
  /** A session's compactions, recorded once each (`compactionStore.ts`, findings loop PC). */
  const compactionOperations = yield* makeCompactionOperations();
  /** Which goals' observations a goal reads as its own (`goalReadsStore.ts`, ST4). */
  const goalReadsOperations = yield* makeGoalReadsOperations({ appendEvent });
  /** The surface tree: nodes, operations and templates (`surfaceStore.ts`, surface tree ST1). */
  const surfaceOperations = yield* makeSurfaceOperations({
    appendEvent,
    readableGoals: goalReadsOperations.readableGoals,
  });
  /** What was reached through this target's assets (`contextStore.ts`, execution contexts). */
  const contextOperations = yield* makeContextOperations({ appendEvent });
  /** What agents may do with it (`permissionStore.ts`, round contexts4). */
  const permissionOperations = yield* makePermissionOperations({
    appendEvent,
    targetContexts: contextOperations.targetContexts,
    surface: surfaceOperations,
    // Declared further down this generator; called only once the store is built.
    targetScope: (targetId) => targetScope(targetId),
  });
  const observationConnections = makeObservationConnections({
    contexts: contextOperations,
    surface: surfaceOperations,
  });
  /** This target's constraints (`constraintStore.ts`, surface tree ST3b-2). */
  const constraintOperations = yield* makeConstraintOperations({
    appendEvent,
    surface: surfaceOperations,
    recordDecision: yoloOperations.recordDecision,
  });
  /** This target's facts (`factStore.ts`, findings loop F2; on nodes, surface tree ST4). */
  const factOperations = yield* makeFactOperations({
    appendEvent,
    surface: surfaceOperations,
    // Declared further down this generator; called only once the store is built.
    targetScope: (targetId) => targetScope(targetId),
  });
  /** Workers' safety stops and what was found of their runs (`attemptChecks.ts`). */
  const attemptCheckOperations = yield* makeAttemptCheckOperations({
    appendEvent,
  });
  /** An observation a refused worker's own; `o` is its table in the statement. */
  const REFUSED_OBSERVATION = (o: string) =>
    sql.literal(REFUSED_OBSERVATION_SQL(o));

  /**
   * Appends one attempt-lifecycle event, in the caller's transaction.
   *
   * A thin wrapper over {@link appendEvent} that exists to make one decision once instead
   * of at three call sites: **the three caller-authority columns are all `null`, and the
   * attempt id goes in `subject_id`.**
   *
   * That looks wrong at a glance — an event about an attempt with a null `attempt_id` —
   * so the reasoning is here rather than in a reviewer's head. Those three columns are
   * *whose authority wrote this*, not *what it is about* (§6, and `contracts/event.ts`
   * states the invariant: for a host-originated mutation they are absent together). Both
   * of these are host-originated. `attempt.started` is written before any credential for
   * that attempt exists — the attempt row has to be there for a credential to be minted
   * against its fence — and `attempt.settled` is written by the supervisor or by the
   * recovery sweep, neither of which presents a worker credential. Filling the columns in
   * would claim the attempt wrote the record of its own beginning and end, which is
   * exactly the conflation the separation exists to prevent.
   *
   * Nothing is lost: the attempt is the event's *subject*, which is what `subject_id` is
   * for, and the payload carries the intent and the rest. A reader asking "what happened
   * to attempt X" matches `subject_id`, and the same query finds the row whether the
   * supervisor or the sweep wrote it.
   */
  const appendAttemptEvent = Effect.fnUntraced(function* (input: {
    readonly kind: "attempt.started" | "attempt.settled";
    readonly targetId: string;
    readonly attemptId: string;
    readonly operation: string;
    readonly payload: Record<string, unknown>;
    readonly recordedAt: number;
  }) {
    return yield* appendEvent({
      kind: input.kind,
      targetId: input.targetId,
      callerScope: null,
      intentId: null,
      attemptId: null,
      operation: input.operation,
      operationId: null,
      subjectId: input.attemptId,
      payload: input.payload,
      recordedAt: input.recordedAt,
    });
  });

  /**
   * Appends one round-lifecycle event, in the caller's transaction.
   *
   * {@link appendAttemptEvent}'s decision, for the same reason and with the same shape:
   * the three caller-authority columns are null and the **round** id goes in `subject_id`.
   * A round's beginning is written before a credential for it exists — the row has to be
   * there for one to be minted against its fence — and its end is written by the plan
   * supervisor or by the startup sweep, neither of which presents a round credential.
   * Filling the columns in would claim the round wrote the record of its own beginning and
   * end.
   *
   * There is deliberately no `intentId` either, even though a round's whole purpose is to
   * create intents. A round is not *about* one intent, and `intent_id` on this table means
   * "the intent whose authority wrote this".
   */
  const appendRoundEvent = Effect.fnUntraced(function* (input: {
    readonly kind: "plan.round.started" | "plan.round.settled";
    readonly targetId: string;
    readonly roundId: string;
    readonly operation: string;
    readonly payload: Record<string, unknown>;
    readonly recordedAt: number;
  }) {
    return yield* appendEvent({
      kind: input.kind,
      targetId: input.targetId,
      callerScope: null,
      intentId: null,
      attemptId: null,
      operation: input.operation,
      operationId: null,
      subjectId: input.roundId,
      payload: input.payload,
      recordedAt: input.recordedAt,
    });
  });

  /**
   * Enqueues one side-effect request, in the same transaction as its event.
   *
   * `causedByEventId` is a real foreign key, so a request cannot exist without the event
   * that explains it. The recovery policy is not a parameter: it is looked up from
   * {@link OUTBOX_RECOVERY_POLICIES}, because §6 requires one policy per effect *type*
   * and a per-call policy would let two writers disagree about whether the same remote
   * action may be repeated.
   *
   * Every row is written `pending` with no lease and no attempt count. Nothing in this
   * sprint moves it; Sprint 03 claims and dispatches.
   */
  const enqueueRequest = Effect.fnUntraced(function* (input: {
    readonly requestType: OutboxRequestType;
    readonly targetId: string;
    readonly payload: unknown;
    readonly causedByEventId: string;
    readonly enqueuedAt: number;
  }) {
    const cursor = yield* bumpSequence(OUTBOX_SEQUENCE_NAME).pipe(
      Effect.mapError(lift("sequence_cursor", OUTBOX_SEQUENCE_NAME)),
    );
    const sequence = cursor.value;
    const outboxId = `out_${sequence.toString().padStart(6, "0")}`;
    yield* sql`INSERT INTO outbox (
        id, sequence, target_id, request_type, payload, recovery_policy,
        caused_by_event_id, status, attempts, enqueued_at
      ) VALUES (
        ${outboxId}, ${sequence}, ${input.targetId}, ${input.requestType},
        ${JSON.stringify(input.payload)},
        ${OUTBOX_RECOVERY_POLICIES[input.requestType]},
        ${input.causedByEventId}, 'pending', 0, ${input.enqueuedAt}
      )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    return { outboxId, sequence };
  });

  /**
   * The dimension one alias names, with the goal and intent its observation sits under.
   *
   * A join rather than a parse of a JSON column: the alias is resolved to a
   * `dimension_id`, and the scope check needs the raising observation's intent *and*
   * that intent's goal, because the rule relaxed to "same goal, when the caller's own
   * intent declares that dimension" (DECISIONS.md §17).
   */
  const findDimensionByPosition = SqlSchema.findOneOption({
    Request: Schema.Struct({
      observationId: Schema.String,
      position: Schema.Int,
    }),
    Result: Schema.Struct({
      dimension_id: Schema.String,
      source_intent_id: Schema.String,
      source_goal_id: Schema.String,
    }),
    execute: (request) =>
      sql`SELECT dimensions.id AS dimension_id,
            source.intent_id AS source_intent_id,
            source_intent.goal_id AS source_goal_id
          FROM observation_dimensions AS dimensions
          INNER JOIN counted_observations AS source
            ON source.id = dimensions.observation_id
          INNER JOIN intents AS source_intent
            ON source_intent.id = source.intent_id
          WHERE dimensions.observation_id = ${request.observationId}
            AND dimensions.position = ${request.position}`,
  });

  /** How many dimensions one observation holds, for the out-of-range refusal only. */
  const countDimensionsOfObservation = SqlSchema.findOne({
    Request: Schema.String,
    Result: CountRow,
    execute: (observationId) =>
      sql`SELECT COUNT(*) AS value FROM observation_dimensions
          WHERE observation_id = ${observationId}`,
  });

  const observationExists = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (observationId) =>
      sql`SELECT id FROM counted_observations AS observations WHERE id = ${observationId}`,
  });

  /** The goal an intent sits under, and the dimension it declared it addresses. */
  const findIntentLineage = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      goal_id: Schema.String,
      addresses_dimension: Schema.NullOr(Schema.String),
    }),
    execute: (intentId) =>
      sql`SELECT goal_id, addresses_dimension FROM intents
          WHERE id = ${intentId}`,
  });

  const countObservationsForAttempt = SqlSchema.findOne({
    Request: Schema.String,
    Result: CountRow,
    execute: (attemptId) =>
      sql`SELECT COUNT(*) AS value FROM counted_observations AS observations WHERE attempt_id = ${attemptId}`,
  });

  /**
   * The recovery row one pass keyed, read back by that whole key.
   *
   * Every column of the key is bound, so what this returns is the row the pass just
   * wrote or incremented and not a near-neighbour that happens to share three of its
   * columns. A caller is therefore told the values that are actually persisted.
   */
  const findRecoveryRecord = SqlSchema.findOne({
    Request: Schema.Struct({
      attemptId: Schema.String,
      observed: Schema.String,
      prior: Schema.String,
      resulting: Schema.String,
      disposition: Schema.String,
      fenceBefore: Schema.Int,
      fenceAfter: Schema.Int,
    }),
    Result: Schema.Struct({
      times: Schema.Int,
      fence_before: Schema.Int,
      fence_after: Schema.Int,
      first_reconciled_at: Schema.Finite,
    }),
    execute: (request) =>
      sql`SELECT times, fence_before, fence_after, first_reconciled_at
          FROM attempt_recoveries
          WHERE attempt_id = ${request.attemptId}
            AND observed_status = ${request.observed}
            AND prior_status = ${request.prior}
            AND resulting_status = ${request.resulting}
            AND disposition = ${request.disposition}
            AND fence_before = ${request.fenceBefore}
            AND fence_after = ${request.fenceAfter}`,
  });

  /** Lifts a `SqlSchema` failure, whose error channel carries both kinds. */
  const lift =
    (table: string, rowId: string) =>
    (error: { readonly _tag: string; readonly message: string }) =>
      error._tag === "SqlError"
        ? asDatabaseError("query")(error as never)
        : storedRow(table, rowId)(error);

  /**
   * Resolves one follow-up address against stored state, or refuses it.
   *
   * Everything here is exact. The address is parsed, the observation it names is looked
   * up by primary key, its intent is compared with the caller's authenticated intent,
   * and the position is bounds-checked against the list that row actually holds. There
   * is no nearest match, no text comparison and no "probably means": an address that
   * does not resolve is a refusal the worker can read and correct.
   */
  const resolveAddress = Effect.fnUntraced(function* (
    caller: AttemptCaller,
    address: string,
  ) {
    const parsed = parseDimensionAddress(address);
    if (parsed === undefined) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `'${address}' is not an untested-dimension address; use the exact address from the briefing, e.g. obs_000003_attempt-x#u1`,
      });
    }
    const found = yield* findDimensionByPosition({
      observationId: parsed.observationId,
      position: parsed.index,
    }).pipe(Effect.mapError(lift("observation_dimensions", address)));
    if (Option.isNone(found)) {
      // Two different mistakes, told apart so the refusal is correctable. Both cost an
      // extra read, and only on the failing path.
      const exists = yield* observationExists(parsed.observationId).pipe(
        Effect.mapError(lift("observations", parsed.observationId)),
      );
      if (Option.isNone(exists)) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `no observation ${parsed.observationId} exists, so address '${address}' cannot be addressed`,
        });
      }
      const held = yield* countDimensionsOfObservation(
        parsed.observationId,
      ).pipe(Effect.mapError(lift("observation_dimensions", address)));
      return yield* new MutationError({
        reason: "invalid",
        detail: `observation ${parsed.observationId} recorded ${String(held.value)} untested dimensions, so index ${String(parsed.index)} in '${address}' does not exist`,
      });
    }
    const dimension = found.value;
    if (dimension.source_intent_id === caller.intentId) {
      return {
        address,
        dimensionId: dimension.dimension_id,
        ...parsed,
      };
    }
    // The relaxation, and the whole of it: a caller may reach a dimension raised under a
    // *different* intent of the same goal, and only when its own intent recorded that
    // this is the dimension it addresses (migration `0009`). Authority is still checked
    // — it is checked against recorded lineage instead of an assumption — and the
    // caller's claim about its own intent is read from the row, never from the payload.
    const lineage = yield* findIntentLineage(caller.intentId).pipe(
      Effect.mapError(lift("intents", caller.intentId)),
    );
    if (Option.isNone(lineage)) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `address '${address}' belongs to intent ${dimension.source_intent_id}, not to ${caller.intentId}`,
      });
    }
    if (lineage.value.goal_id !== dimension.source_goal_id) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `address '${address}' was raised under goal ${dimension.source_goal_id} and intent ${caller.intentId} sits under goal ${lineage.value.goal_id}; an observation cannot address a dimension from another goal`,
      });
    }
    if (lineage.value.addresses_dimension !== dimension.dimension_id) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `address '${address}' was raised by intent ${dimension.source_intent_id}, not ${caller.intentId}, and intent ${caller.intentId} does not declare that it addresses it; an intent may answer another intent's dimension of the same goal only when it was created saying so`,
      });
    }
    return { address, dimensionId: dimension.dimension_id, ...parsed };
  });

  const selectRoundById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: RoundRow,
    execute: (id) =>
      sql.unsafe(`SELECT ${roundColumns} FROM planner_rounds WHERE id = ?`, [
        id,
      ]),
  });

  /**
   * Every round of one goal, newest first.
   *
   * Newest first because a goal's rounds are read to answer "what did the last one
   * conclude", and the ordering is `started_at` with `id` as the tie-break — round ids are
   * monotonic within a process, so the pair is a total order even for two rounds opened in
   * one millisecond.
   */
  const selectRoundsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: RoundRow,
    execute: (goalId) =>
      sql.unsafe(
        `SELECT ${roundColumns} FROM planner_rounds
         WHERE goal_id = ?
         ORDER BY started_at DESC, id DESC`,
        [goalId],
      ),
  });

  /** Reads one round inside whatever transaction is in force, or reports the row. */
  const roundOrFail = Effect.fnUntraced(function* (roundId: string) {
    const row = yield* selectRoundById(roundId).pipe(
      Effect.mapError((error) =>
        error._tag === "SqlError"
          ? asDatabaseError("query")(error)
          : storedRow("planner_rounds", roundId)(error),
      ),
    );
    return Option.getOrUndefined(row);
  });

  /**
   * A goal's ownership and lifecycle, which is all an authority check needs.
   *
   * Not {@link goalSelect}: that carries three correlated count subqueries for a list
   * row, and an authority check that paid for them would be paying to count observations
   * in order to answer "is this goal yours".
   */
  const goalAuthorityRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      target_id: Schema.String,
      status: GoalStatus,
      started_at: Schema.NullOr(Schema.Finite),
    }),
    execute: (goalId) =>
      sql`SELECT id, target_id, status, started_at FROM goals WHERE id = ${goalId}`,
  });

  /* ── The authority paths ──────────────────────────────────────────────────────
   *
   * One path per {@link CallerContext} tag (the spec's decision 2), each making the
   * checks that kind of authority can actually make:
   *
   * - **attempt** — the attempt is registered for this target *and* intent, it is still
   *   `running`, and its fence is the one the credential carries.
   * - **round** — the round exists, belongs to this target *and* goal, is still
   *   `running`, and its fence is the one the credential carries.
   * - **goal** — the goal exists, belongs to this target, and has not ended. There is no
   *   fence to check: an ended goal is the thing that stops a goal credential, which is
   *   why the column does not exist (see {@link GoalCaller}).
   *
   * Each path is reached through a wrapper that takes the **union** and refuses a caller
   * of the wrong kind first, naming the write it refused. That order matters: "you are
   * not that kind of caller" is a different correction from "your authority has expired",
   * and a round credential presented for an observation deserves the first, not a
   * confusing report about a round it never named.
   *
   * Refusals keep the register the existing ones use: second person, saying what was
   * refused and what that means for the write just attempted.
   */

  /** Checks a worker attempt still holds write authority over the attempt it claims. */
  const checkAttemptAuthority = Effect.fnUntraced(function* (
    caller: AttemptCaller,
  ) {
    const attempt = yield* attemptOrFail(caller.attemptId);
    if (
      attempt === undefined ||
      attempt.target_id !== caller.targetId ||
      attempt.intent_id !== caller.intentId
    ) {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `attempt ${caller.attemptId} is not registered for target ${caller.targetId} and intent ${caller.intentId}`,
      });
    }
    if (attempt.status !== "running") {
      return yield* new MutationError({
        reason: "stale",
        detail: `attempt ${caller.attemptId} is ${attempt.status}; its write authority ended when it stopped running, so this observation was NOT recorded`,
      });
    }
    if (attempt.write_fence !== caller.attemptFence) {
      return yield* new MutationError({
        reason: "stale",
        detail: `write authority for attempt ${caller.attemptId} was revoked: this credential carries fence ${String(caller.attemptFence)} and the attempt is at ${String(attempt.write_fence)}`,
      });
    }
    // Its worker ended it with end_attempt (bug-forge C3): its writes ended with it.
    if (attempt.end_at !== null) {
      return yield* new MutationError({
        reason: "stale",
        detail: `attempt ${caller.attemptId} was ended with end_attempt; its writes ended with it, so this was NOT recorded. Call no more tools: bit is ending your session`,
      });
    }
    return attempt;
  });

  /**
   * Checks a planner round still holds write authority over the round it claims.
   *
   * Four checks and no fifth: the round exists, it is this target's and this goal's, it is
   * `running`, and its fence is the one the credential carries.
   *
   * **It does not read `goals.status`, so a round authenticated before its goal ended
   * keeps writing until it settles.** Written down because it is exactly the kind of
   * absence a later reader would take for an oversight. It is the attempt rule, not an
   * omission: ending a goal records state and interrupts nothing (the spec's decision 8),
   * and {@link settleAttempt}'s authority check does not consult the goal either. A
   * planner round in flight is the same kind of thing as an attempt in flight — work the
   * operator may have reasons to let finish — and tearing its authority out from under it
   * mid-call would make a goal ending look to the planner like a broken server.
   *
   * What stops the work is **dispatch**, not this check. {@link openRound} refuses to open
   * a round under an ended goal, `claimIntent` refuses an intent whose goal has ended, and
   * `endGoal` is what makes both true. So an ended goal takes no new rounds and no new
   * attempts; the one round that was already running finishes and settles.
   *
   * The gap that would leave is narrow and real: a running round adding intents under a
   * goal nobody wants worked. **It is closed inside {@link addRoundIntent}**, which is
   * where the budget and duplicate rules already live and the only place a round writes to
   * the graph — a round caller whose goal is not `active` is refused there with
   * `RoundIntentRefused.goal_ended`. So what reaches this check under an ended goal is
   * `recordRoundDisposition`, which records what the round concluded about a goal that has
   * ended: a true statement, and the one this check is deliberately permissive for.
   *
   * An earlier version of this comment said slice 7 *would* close it and that nothing
   * called `add_intent` (the tool's name then) with a round caller yet. Both were true when written and a reader
   * would now conclude the gap is open.
   */
  const checkRoundAuthority = Effect.fnUntraced(function* (
    caller: Pick<
      RoundCaller,
      "roundId" | "targetId" | "goalId" | "roundFence" | "callerScope"
    >,
  ) {
    const round = yield* roundOrFail(caller.roundId);
    if (
      round === undefined ||
      round.target_id !== caller.targetId ||
      round.goal_id !== caller.goalId
    ) {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `round ${caller.roundId} is not registered for target ${caller.targetId} and goal ${caller.goalId}`,
      });
    }
    if (round.status !== "running") {
      return yield* new MutationError({
        reason: "stale",
        detail: `round ${caller.roundId} is ${round.status}; its write authority ended when it stopped running, so nothing was recorded`,
      });
    }
    if (round.write_fence !== caller.roundFence) {
      return yield* new MutationError({
        reason: "stale",
        detail: `write authority for round ${caller.roundId} was revoked: this credential carries fence ${String(caller.roundFence)} and the round is at ${String(round.write_fence)}`,
      });
    }
    return round;
  });

  /**
   * Checks a goal agent's goal still exists, is this target's, and has not ended.
   *
   * Two refusals, not three. There is no fence because a goal credential has none, and
   * the reason is {@link GoalCaller}'s: grants live in memory, so one cannot survive a
   * restart to be replayed. An ended goal is what revokes this authority durably, and
   * ending a goal is exactly the act an operator or a planner performs to do it.
   */
  const checkGoalAuthority = Effect.fnUntraced(function* (caller: GoalCaller) {
    const goal = yield* goalAuthorityRow(caller.goalId).pipe(
      Effect.mapError(lift("goals", caller.goalId)),
    );
    if (Option.isNone(goal) || goal.value.target_id !== caller.targetId) {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `goal ${caller.goalId} is not registered for target ${caller.targetId}`,
      });
    }
    if (!goalIsOpen(goal.value.status)) {
      return yield* new MutationError({
        reason: "stale",
        detail: `goal ${caller.goalId} is ${goal.value.status}; its authority ended when the goal ended, so nothing was recorded`,
      });
    }
    return goal.value;
  });

  /**
   * Narrows the caller to a worker attempt and checks that attempt's authority.
   *
   * `write` is the thing being attempted, in the words the refusal should use ("record an
   * observation"). The kind check happens before any read, so a caller of the wrong kind
   * costs nothing and is told the one true thing: that this is not a write its authority
   * covers.
   *
   * It runs **before** the receipt lookup in the callers below, which looks like a
   * departure from their documented "receipt first, then authority" order and is not: a
   * receipt key is namespaced to `callerScope`, and no round or goal scope can ever hold
   * an observation receipt, so there is no replay this can refuse.
   */
  const attemptCallerOrFail = Effect.fnUntraced(function* (
    caller: CallerContext,
    write: string,
  ) {
    if (caller._tag !== "attempt") {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `${describeCaller(caller)} may not ${write}: that is a worker attempt's write, and nothing was recorded`,
      });
    }
    return caller;
  });

  /** Narrows the caller to a planner round. The round's own authority is checked after. */
  const roundCallerOrFail = Effect.fnUntraced(function* (
    caller: CallerContext,
    write: string,
  ) {
    if (caller._tag !== "round") {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `${describeCaller(caller)} may not ${write}: that is a planner round's write, and nothing was recorded`,
      });
    }
    return caller;
  });

  /**
   * Narrows the caller to a goal agent. The goal's own authority is checked by the write.
   *
   * {@link roundCallerOrFail}'s sibling. The two writes a goal agent makes — recording a
   * steer and ending the goal — both resolve the goal from `caller.goalId`, so this check
   * is what makes "an agent writes only about its own goal" a property of the type rather
   * than of care at each call site.
   */
  const goalCallerOrFail = Effect.fnUntraced(function* (
    caller: CallerContext,
    write: string,
  ) {
    if (caller._tag !== "goal") {
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `${describeCaller(caller)} may not ${write}: that is a goal agent's write, and nothing was recorded`,
      });
    }
    return caller;
  });

  /**
   * What kind of authority this caller holds, checked against stored state.
   *
   * The public face of the three paths above, and the one place a later slice's tool
   * handler should ask "is this credential still good?" before it does anything on the
   * caller's behalf. The answer is tagged, so a handler that wants an attempt cannot read
   * a round's answer as one.
   */
  const callerAuthority = Effect.fn("ObservationStore.callerAuthority")(
    function* (caller: CallerContext) {
      switch (caller._tag) {
        case "attempt": {
          const attempt = yield* checkAttemptAuthority(caller);
          return {
            _tag: "attempt",
            attemptId: attempt.id,
            intentId: attempt.intent_id,
            targetId: attempt.target_id,
            fence: attempt.write_fence,
          } satisfies CallerAuthority;
        }
        case "round": {
          const round = yield* checkRoundAuthority(caller);
          return {
            _tag: "round",
            roundId: round.id,
            goalId: round.goal_id,
            targetId: round.target_id,
            fence: round.write_fence,
          } satisfies CallerAuthority;
        }
        case "goal": {
          const goal = yield* checkGoalAuthority(caller);
          return {
            _tag: "goal",
            goalId: goal.id,
            targetId: goal.target_id,
          } satisfies CallerAuthority;
        }
        /**
         * The scope importer holds no stored authority, so this refuses rather than
         * answering.
         *
         * **Refused, not given a fourth {@link CallerAuthority} member**, and the
         * distinction is the point. This function's promise is "checked against stored
         * state", and there is no state to check: an import is not a row. An
         * `{ _tag: "importer" }` member would be a value that satisfies the type while
         * nothing was verified, which is exactly the shape a later caller would read as
         * clearance.
         *
         * Nothing calls this for an importer today, because its two writes take a
         * {@link HostContext} and never a credential. This case exists so that a caller
         * that tried would be told why rather than compiled against a surprise.
         */
        case "challenger":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds a stage's authority, which the chain store checks on each write; there is no single row to report`,
          });
        case "butler":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds a stage's authority, which each of its writes checks against its round; it creates no intent and records no disposition`,
          });
        case "evaluator":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds a stage's authority, which its one write checks against its round; there is no single row to report`,
          });
        case "worker_evaluator":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds one run's authority, which its one write checks; there is no attempt, round or goal to report`,
          });
        case "importer":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds no stored authority to check: an import is not a row, and the importer's writes are the operator's own (addScopeEntry, importAsset) rather than a credential's`,
          });
        case "triager":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds one run's authority, which the triage store checks when it takes the verdict; there is no attempt, round or goal to report`,
          });
        case "reviewer":
          return yield* new MutationError({
            reason: "unauthorized",
            detail: `${describeCaller(caller)} holds one run's authority, which the report store checks when it takes the verdict; there is no attempt, round or goal to report`,
          });
      }
    },
  );

  /**
   * Writes one observation under the authenticated caller's identity.
   *
   * Receipt semantics, unchanged: an exact retry of `operationId` returns the original
   * result with `replayed: true` and writes nothing; the same ID with different input
   * fails as a conflict and writes nothing. The receipt key is namespaced to
   * `caller.callerScope`, so one worker's operation IDs can never collide with or
   * address another's.
   *
   * **Order: receipt first, then authority.** A matching receipt is answered before the
   * attempt's authority is consulted, and that is deliberate. A replay writes nothing
   * and creates no external effect — it hands back a result this store already
   * committed, to the only caller whose scope can name it. Refusing it would make a
   * transport retry that crossed a settlement boundary look like lost evidence, which
   * is the one thing a worker must never be told wrongly. A *new* write is where
   * authority is enforced, because that is where something would actually change.
   *
   * All of it — the receipt lookup, the authority check, the address resolution, the
   * sequence bump, the observation insert, the follow-up links and the receipt insert —
   * runs in one transaction. A refusal short-circuits by failing inside it, which rolls
   * it back; that is why the sequence cannot advance on a refused call and why a
   * half-linked observation cannot exist.
   *
   * `recordedAt` comes from the `Clock`, not `Date.now()`, so a test can fix it.
   */
  /**
   * What a new observation is held to before anything of it is written, after its receipt
   * and its attempt's authority: the pairing rule, its addresses and its asset links.
   * Transaction-local. A refusal fails the transaction, so nothing is written.
   */
  const checkedObservation = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: RecordObservationInput,
    /** A triaged positive: a question whose about names no node never refuses it. */
    triaged = false,
  ) {
    // The pairing rule (findings loop F1): an inconclusive outcome names its
    // reason, and no other outcome carries one. After the receipt, so a retry of
    // an accepted call is answered as it was; before anything is written, and
    // before the column's CHECK could refuse the misplaced half without a sentence.
    const reasonProblem = inconclusiveReasonProblem(
      input.outcome,
      input.inconclusiveReason,
    );
    if (reasonProblem !== undefined) {
      return yield* new MutationError({
        reason: "invalid",
        detail: observationReasonRefusal(reasonProblem, input.outcome),
      });
    }

    // Duplicates are refused rather than collapsed: the primary key would
    // swallow the second silently, and a worker that sent the same address
    // twice has made a mistake worth telling it about.
    const seen = new Set<string>();
    for (const address of input.addressesDimensions) {
      if (seen.has(address)) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `address '${address}' is listed twice in addresses_dimensions`,
        });
      }
      seen.add(address);
    }
    const addressed = yield* Effect.forEach(
      input.addressesDimensions,
      (address) => resolveAddress(worker, address),
    );
    // The assets it names, reduced to identities before anything is written (goal
    // port G1): one that cannot be read refuses the whole call.
    const assetLinks = yield* resolveObservationAssets(input.assets ?? []);
    // What each dimension is about (encv), before anything is written and before a triage
    // run is spent: a member its links name, or a node that exists. A path on a host this
    // observation links may name a node its own write makes: that one is resolved after the
    // write, in the same transaction, and a refusal there undoes it.
    const named = assetLinks.flatMap((link) =>
      link.members.map((each) => each.member.key),
    );
    const linkedHosts = new Set(
      assetLinks.map((link) => surfaceHostKeyOf(link.identity)),
    );
    for (const [position, dimension] of input.untestedDimensions.entries()) {
      const about = dimensionAbout(dimension);
      if (about === undefined || triaged) continue;
      const spelled = memberKeyOf(about);
      if (!isMemberRefusal(spelled) && named.includes(spelled.key)) continue;
      if (linkedHosts.has(pathHost(about))) continue;
      const found = yield* surfaceOperations.dimensionNode({
        targetId: worker.targetId,
        about,
        members: named.map((key) => ({ key, nodeId: "" })),
      });
      if ("refused" in found)
        return yield* new MutationError({
          reason: "invalid",
          detail: `untested_dimensions[${String(position)}].${found.refused}. Nothing was recorded: name a member in the asset entry that carried it, or fix the about, and send the observation again`,
        });
    }
    return { addressed, assetLinks };
  });

  /**
   * Writes one observation and everything of it — its dimensions, its links, its cited
   * requests, its event and the request the event implies — and answers the worker's
   * result. Transaction-local: the caller's transaction also writes the receipt, and, for a
   * triaged positive, the triage row's new state.
   *
   * `settled` is what the result says of a positive's check (findings loop F4); absent for
   * an observation that was not triaged.
   */
  const insertObservation = Effect.fnUntraced(function* (
    worker: Omit<AttemptCaller, "attemptFence" | "_tag">,
    sent: RecordObservationInput,
    recordedAt: number,
    /** A triaged positive's verdict, and when the claim was submitted. */
    settled?: {
      readonly triage: NonNullable<RecordObservationResult["triage"]>;
      readonly since: number;
    },
  ) {
    const fitting =
      settled === undefined
        ? { input: sent, triage: undefined }
        : yield* withoutPayloadAssets(worker, sent, settled.triage);
    const { input, triage } = fitting;
    const { addressed, assetLinks } = yield* checkedObservation(
      { ...worker, _tag: "attempt", attemptFence: 0 },
      input,
      triage !== undefined,
    );

    // Allocated inside the transaction, so a sequence gap cannot outlive a rollback.
    const cursor = yield* bumpSequence(SEQUENCE_NAME).pipe(
      Effect.mapError(lift("sequence_cursor", SEQUENCE_NAME)),
    );
    const sequence = cursor.value;

    const observationId = `obs_${sequence.toString().padStart(6, "0")}_${worker.attemptId}`;
    const provenance: ObservationProvenance = {
      targetId: worker.targetId,
      intentId: worker.intentId,
      attemptId: worker.attemptId,
      harnessSessionId: worker.harnessSessionId,
      workerId: worker.workerId,
      recordedAt,
    };

    // `facts_revision`: the facts its attempt was told (findings loop F2),
    // copied from the attempt's stamp so a reader knows its premises.
    yield* sql`INSERT INTO observations (
      id, sequence, record_format, target_id, intent_id, attempt_id,
      harness_session_id, worker_id, tested_claim, outcome, inconclusive_reason,
      result_line,
      interpretation, limitations, untested_dimensions, recorded_at, setup, cases,
      summary_conditions, summary_observed_behavior, summary_evidence_refs,
      facts_revision
    ) VALUES (
      ${observationId}, ${sequence}, ${STORED_FORMAT[OBSERVATION_WRITE_FORMAT]},
      ${worker.targetId}, ${worker.intentId}, ${worker.attemptId},
      ${worker.harnessSessionId}, ${worker.workerId},
      ${input.testedClaim}, ${input.outcome},
      ${input.inconclusiveReason ?? null}, ${input.resultLine},
      ${input.interpretation},
      ${JSON.stringify(input.limitations)},
      ${JSON.stringify(input.untestedDimensions.map(untestedDimensionText))},
      ${recordedAt}, ${input.setup}, ${JSON.stringify(input.cases)},
      NULL, NULL, NULL,
      (SELECT facts_revision FROM attempts WHERE id = ${worker.attemptId})
    )`.pipe(Effect.mapError(asDatabaseError("transaction")));

    // This observation's own untested dimensions, as rows with their own
    // identities (migration `0008`). Written here, in the same transaction as
    // the observation and from the same list, which is what makes the JSON
    // column and these rows two views of one write rather than two records that
    // can drift. Position is the index in the submitted list, so the wire alias
    // the briefing prints resolves back to the row this loop created.
    for (const [position, dimension] of input.untestedDimensions.entries()) {
      yield* sql`INSERT INTO observation_dimensions (
        id, observation_id, position, text, created_at
      ) VALUES (
        ${newDimensionId()}, ${observationId}, ${position},
        ${untestedDimensionText(dimension)}, ${recordedAt}
      )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    }

    // After the observation row, because both link columns are real foreign
    // keys and SQLite checks them immediately.
    for (const link of addressed) {
      yield* sql`INSERT INTO observation_dimension_links (
        observation_id, dimension_id, address, created_at
      ) VALUES (
        ${observationId}, ${link.dimensionId}, ${link.address},
        ${recordedAt}
      )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    }

    // Its asset links (goal port G1), after the observation row for the foreign
    // key: an asset not yet recorded is recorded here, with its discovery.
    const { linked, treeChanges, members } = yield* linkObservationAssets(
      { ...worker, _tag: "attempt", attemptFence: 0 },
      {
        observationId,
        operationId: input.operationId,
        links: assetLinks,
        recordedAt,
      },
    );

    // The node each dimension is about (encv), now that its members are nodes. A path that
    // names none refuses the call, but never a triaged positive (round graphids): its
    // verdict is in, so the question is kept without a node and the receipt says so.
    const unplacedQuestions: string[] = [];
    for (const [position, dimension] of input.untestedDimensions.entries()) {
      const about = dimensionAbout(dimension);
      if (about === undefined) continue;
      const found = yield* surfaceOperations.dimensionNode({
        targetId: worker.targetId,
        about,
        members,
      });
      if ("refused" in found) {
        if (triage === undefined)
          return yield* new MutationError({
            reason: "invalid",
            detail: `untested_dimensions[${String(position)}].${found.refused}. Nothing was recorded`,
          });
        yield* Effect.logWarning(
          "a triaged positive's question names no node; it was recorded without one",
          { observationId, position, about },
        );
        unplacedQuestions.push(
          `untested_dimensions[${String(position)}] is recorded on no node: ${found.refused}. The observation is recorded; do not send it again for this.`,
        );
        continue;
      }
      yield* sql`UPDATE observation_dimensions SET node_id = ${found.nodeId}
          WHERE observation_id = ${observationId} AND position = ${position}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
    }

    // Where its claim sits (round ptree): the node it named, on the path of what its links
    // were just recorded on. Checked before the write (`refuseMisplacedNode`); a positive
    // that settles after the tree moved under it is recorded unplaced rather than lost, and
    // its receipt says so.
    let placed: string | undefined;
    if (input.node !== undefined) {
      const placing = yield* surfaceOperations.placeObservation({
        targetId: worker.targetId,
        observationId,
        path: input.node,
        at: recordedAt,
      });
      if ("refused" in placing) {
        const detail = misplacedNodeRefusal({
          node: placing.refused,
          accepted: placing.accepted,
          consequence:
            triage === undefined ? "Nothing was recorded" : "It was not placed",
          again:
            triage === undefined
              ? "Send the observation again under the same operation_id with one of them as node."
              : `Place it with move_observation(observation_id: "${observationId}", node: <one of them>).`,
        });
        if (triage === undefined)
          return yield* new MutationError({ reason: "invalid", detail });
        yield* Effect.logWarning(
          "a triaged positive's node was no longer on its links' paths when it settled; it was recorded unplaced",
          { observationId, node: placing.refused },
        );
        placed = `not placed: ${detail}`;
      } else {
        const receipt = yield* surfaceOperations.placementReceipt({
          targetId: worker.targetId,
          observationId,
        });
        placed = placementLine({
          path: receipt?.path ?? placing.to,
          covers: receipt?.covers ?? 0,
          tested: receipt?.tested ?? 0,
          observationId,
        });
      }
    }

    // What it reached through those assets (execution contexts), after its links: a way in
    // is a node they are recorded on. Checked before the write (`refuseConnections`); one
    // that no longer fits a positive settling now is left out, and its receipt says so.
    const connections =
      (input.connections ?? []).length === 0
        ? undefined
        : yield* observationConnections
            .write({
              targetId: worker.targetId,
              observationId,
              connections: input.connections ?? [],
              at: recordedAt,
              ...(settled === undefined
                ? {}
                : {
                    settling: {
                      harnessSessionId: worker.harnessSessionId,
                      since: settled.since,
                    },
                  }),
            })
            .pipe(Effect.mapError(connectionFailure));
    if (connections !== undefined && connections.leftOut.length > 0)
      yield* Effect.logWarning(
        "a triaged positive's connection no longer fitted when it settled; it was recorded without it",
        { observationId, leftOut: connections.leftOut },
      );

    // A finding intent's worker writes the report next, and this positive is what the
    // finding rests on: it is told where what it reached belongs (round contexts3).
    const reportsReached =
      (connections?.recorded.length ?? 0) > 0 &&
      input.outcome === "positive" &&
      (yield* sql<{ kind: string }>`SELECT kind FROM intents
          WHERE id = ${worker.intentId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      ))[0]?.kind === "finding";

    // The stored proxy requests it cites (findings loop F4), in the order given: plain
    // data, kept as sent.
    for (const [position, request] of (input.requests ?? []).entries()) {
      yield* sql`INSERT INTO observation_requests (
        observation_id, position, caido_id, kind, why_not_replayed, identifies
      ) VALUES (
        ${observationId}, ${position}, ${request.caidoId}, ${request.kind},
        ${request.whyNotReplayed ?? null}, ${request.identifies ?? null}
      )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    }

    const result: RecordObservationResult = {
      observationId,
      sequence,
      replayed: false,
      provenance,
      ...(input.assets === undefined ? {} : { assets: linked }),
      ...(placed === undefined ? {} : { placed }),
      ...(connections === undefined
        ? {}
        : {
            connections: connections.recorded,
            ...(connections.leftOut.length === 0
              ? {}
              : { connectionsLeftOut: connections.leftOut }),
          }),
      ...(reportsReached ? { inYourReport: FINDING_REACHED_GUIDANCE } : {}),
      ...(unplacedQuestions.length === 0 ? {} : { unplacedQuestions }),
      ...(triage === undefined ? {} : { triage }),
    };

    // The event and the obligation it implies, in this same transaction. A
    // refusal above rolled back before reaching here, which is why a conflicting
    // retry writes no event and no outbox row either — not because the code
    // checks for one, but because there is no path to this point that is not
    // committing everything.
    const event = yield* appendEvent({
      kind: "observation.recorded",
      targetId: worker.targetId,
      callerScope: worker.callerScope,
      intentId: worker.intentId,
      attemptId: worker.attemptId,
      operation: "record_observation",
      operationId: input.operationId,
      subjectId: observationId,
      payload: {
        observationId,
        sequence,
        outcome: input.outcome,
        ...(input.inconclusiveReason === undefined
          ? {}
          : { inconclusiveReason: input.inconclusiveReason }),
        testedClaim: input.testedClaim,
        addressedDimensionIds: addressed.map((link) => link.dimensionId),
        untestedDimensionCount: input.untestedDimensions.length,
        assets: linked.map((link) => ({
          assetId: link.assetId,
          identity: link.identity,
          relation: link.relation,
        })),
        ...((input.requests ?? []).length === 0
          ? {}
          : { citedRequests: (input.requests ?? []).length }),
        ...(triage === undefined ? {} : { triage: triage.status }),
      },
      recordedAt,
    });
    yield* enqueueRequest({
      requestType: "notification.deliver",
      targetId: worker.targetId,
      payload: {
        subject: "observation.recorded",
        observationId,
        intentId: worker.intentId,
        outcome: input.outcome,
        testedClaim: input.testedClaim,
      },
      causedByEventId: event.eventId,
      enqueuedAt: recordedAt,
    });

    // Constraints that followed a gRPC re-declaration (ST3b-2 review 1, M1) ride beside the
    // result, never in it: the receipt replays the result, and the caller tells them once.
    return { result, treeChanges };
  });

  /**
   * Refuses an observation whose `node` is not on the path of a url it lists (round ptree),
   * naming the nodes it takes — before anything is written and before a triage run is
   * spent. The nodes are read, not written: where each listed asset hangs, or where its
   * write will put it ({@link SurfaceOperations.placementCandidates}). A call that names no
   * node passes here: the tool refuses one that lists assets without it, and the store
   * places such an observation nowhere — nothing is filled in from the intent.
   *
   * Its own step and not part of {@link checkedObservation}, for the reason
   * {@link refuseContradictingOperations} is: a triaged positive settles after the tree may
   * have moved, and its placement is then made from what was written (see `insertObservation`).
   */
  const refuseMisplacedNode = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: RecordObservationInput,
  ) {
    if (input.node === undefined) return;
    const accepted = yield* nodeCandidates(worker.targetId, input.assets ?? []);
    const wanted = normalisedPath(input.node);
    if (yield* isCandidate(worker.targetId, accepted, wanted)) return;
    return yield* new MutationError({
      reason: "invalid",
      detail: misplacedNodeRefusal({
        node: wanted,
        accepted: accepted.paths,
        consequence: "Nothing was recorded",
        again:
          "Send the observation again under the same operation_id with one of them as node.",
      }),
    });
  });

  /** Whether a path names one of {@link nodeCandidates}, in any spelling they take. */
  const isCandidate = Effect.fnUntraced(function* (
    targetId: string,
    accepted: {
      readonly paths: readonly string[];
      readonly raw: readonly string[];
    },
    wanted: string,
  ) {
    return (
      accepted.paths.includes(wanted) ||
      accepted.raw.includes(wanted) ||
      // The path as the tree spells it now, for one from before a merge (round graphids).
      accepted.paths.includes(
        yield* surfaceOperations.keptPath(targetId, wanted),
      )
    );
  });

  /** A refused connection as the call's refusal; any other failure as it is. */
  const connectionFailure = <E>(error: E | ConnectionRefused) =>
    error instanceof ConnectionRefused
      ? new MutationError({
          reason: "invalid",
          detail: `${error.detail}. Nothing was recorded: fix or drop that connection and send the observation again under the same operation_id`,
        })
      : error;

  /**
   * Refuses an observation with a connection that breaks a rule as things stand
   * (`observationConnections.ts`), before anything is written and before a triage run is
   * spent. Its own step for the reason {@link refuseMisplacedNode} is: when a triaged
   * positive settles, a connection that no longer fits is left out instead.
   */
  const refuseConnections = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: RecordObservationInput,
  ) {
    const connections = input.connections ?? [];
    if (connections.length === 0) return;
    const accepted = yield* nodeCandidates(worker.targetId, input.assets ?? []);
    yield* observationConnections
      .check({
        targetId: worker.targetId,
        outcome: input.outcome,
        connections,
        accepts: (path) => isCandidate(worker.targetId, accepted, path),
        accepted: accepted.paths,
        hostOf: pathHost,
      })
      .pipe(Effect.mapError(connectionFailure));
  });

  /**
   * Whether a URL is a loopback address no agent should take for an asset: the target has
   * something in scope, and this address is not covered. With nothing in scope, or for a
   * target whose lab runs on loopback and says so, nothing is refused. `localhost` and
   * `127.0.0.1` cover each other, because an operator types either for the same service.
   */
  const uncoveredLoopback = Effect.fnUntraced(function* (
    targetId: string,
    asset: {
      readonly url: string;
      readonly method?: string | null | undefined;
    },
  ) {
    const method = asset.method ?? null;
    const identity = assetIdentityOf({
      kind: method === null ? "host" : "endpoint",
      url: asset.url,
      method,
    });
    if (isAssetIdentityRefusal(identity)) return false;
    const host = normaliseHost(identity.host);
    if (!isLoopbackHost(host)) return false;
    const scope = yield* readScope(targetId);
    const somethingIn =
      scope.entries.some((entry) => entry.effect === "in") ||
      [...scope.hostLabels.values()].some((label) => label.state === "in") ||
      scope.labelledAssets.some((each) => each.label.state === "in");
    if (!somethingIn) return false;
    const assetLabel = scope.labelledAssets.find(
      (each) => each.identity === identity.identity,
    )?.label;
    const spellings =
      host === "localhost" || host === "127.0.0.1"
        ? ["localhost", "127.0.0.1"]
        : [host];
    return !spellings.some(
      (spelling) =>
        scopeStateOf({
          entries: scope.entries,
          hostLabel: scope.hostLabels.get(spelling),
          assetLabel,
          subject: { host: spelling },
        }).state === "in",
    );
  });

  /**
   * Refuses an observation that lists such a loopback address as an asset, naming the entry,
   * before anything is written and before a triage run is spent. Its own step, because a
   * claim accepted before this rule, or before the scope that makes it hold, still settles
   * ({@link withoutPayloadAssets}).
   */
  const refuseLoopbackAssets = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: RecordObservationInput,
  ) {
    for (const [index, entry] of (input.assets ?? []).entries())
      if (yield* uncoveredLoopback(worker.targetId, entry))
        return yield* new MutationError({
          reason: "invalid",
          detail: `assets[${String(index)}]: ${loopbackRefusalOf(entry.url)}. Nothing was recorded: fix or drop that entry and send the observation again`,
        });
  });

  /**
   * A positive settling now without the assets it could no longer be sent with: a traversal,
   * and a loopback address nothing in scope covers. Its verdict stands, so it is recorded,
   * and its receipt says what it is not linked to.
   */
  const withoutPayloadAssets = Effect.fnUntraced(function* (
    worker: { readonly targetId: string; readonly attemptId: string },
    input: RecordObservationInput,
    triage: NonNullable<RecordObservationResult["triage"]>,
  ) {
    const kept: ObservationAssetInput[] = [];
    const reasons: string[] = [];
    for (const entry of input.assets ?? [])
      if (traversalRefusalOf(entry.url) !== undefined)
        reasons.push(
          `${entry.url}, because a path with a .. segment is a payload and not an endpoint`,
        );
      else if (yield* uncoveredLoopback(worker.targetId, entry))
        reasons.push(
          `${entry.url}, because it is a loopback address that nothing in scope covers`,
        );
      else kept.push(entry);
    if (reasons.length === 0) return { input, triage };
    yield* Effect.logWarning(
      "a triaged positive listed an asset that may not be recorded; it was recorded without that entry",
      { targetId: worker.targetId, attemptId: worker.attemptId, reasons },
    );
    return {
      input: { ...input, assets: kept },
      triage: {
        ...triage,
        detail: `${triage.detail} It is linked to no asset for ${reasons.join("; and for ")}. Do not send the observation again for this.`,
      },
    };
  });

  /**
   * The nodes an observation listing these assets may be placed on (round ptree), and the
   * raw `METHOD host:port/path` of each endpoint, which names the node it hangs on as it
   * does in every read.
   */
  const nodeCandidates = Effect.fnUntraced(function* (
    targetId: string,
    assets: readonly ObservationAssetInput[],
  ) {
    const links = yield* resolveObservationAssets(assets);
    const paths = yield* surfaceOperations.placementCandidates({
      targetId,
      links: links.map((link) => ({
        identity: link.identity,
        operations: link.operations,
        members: link.members,
      })),
    });
    const raw = links.flatMap((link) =>
      link.identity.path === null || link.identity.method === null
        ? []
        : [
            `${link.identity.method} ${surfaceHostKeyOf(link.identity)}${link.identity.path}`,
          ],
    );
    return { paths, raw };
  });

  /**
   * What `record_observation` names when a call lists assets and no node (round ptree): the
   * nodes it takes for those assets, or none when a url cannot be read — the call is then
   * refused for that url as well, once it names a node.
   */
  const observationNodeCandidates = Effect.fn(
    "ObservationStore.observationNodeCandidates",
  )(function* (targetId: string, assets: readonly ObservationAssetInput[]) {
    for (const asset of assets)
      if (yield* uncoveredLoopback(targetId, asset)) return [];
    return yield* nodeCandidates(targetId, assets).pipe(
      Effect.map((found) => found.paths),
      Effect.catchTag("MutationError", () =>
        Effect.succeed([] as readonly string[]),
      ),
    );
  });

  /**
   * A worker moves one of its observations to another node (round ptree): only the node
   * changes — claim, outcome, evidence, links and triage stay as recorded — and only to a
   * node on the path of a url the observation lists. Only the harness session that recorded
   * it may, while that session's attempt runs: the attempt's authority is the caller's, and
   * the observation's attempt must be the caller's or one the caller's session continued
   * (paused and resumed under a new attempt), as the contested mark follows the session.
   * Writes `observation.moved` when the node changed; a move to where it already sits
   * answers the same receipt and writes nothing.
   */
  const moveObservation = Effect.fn("ObservationStore.moveObservation")(
    function* (
      caller: CallerContext,
      input: { readonly observationId: string; readonly node: string },
    ) {
      const worker = yield* attemptCallerOrFail(caller, "move an observation");
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* checkAttemptAuthority(worker);
            const rows = yield* sql<{
              attempt_id: string;
              target_id: string;
            }>`SELECT attempt_id, target_id FROM counted_observations
                WHERE id = ${input.observationId}`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            const row = rows[0];
            if (row === undefined || row.target_id !== worker.targetId)
              return yield* new MutationError({
                reason: "invalid",
                detail: `'${input.observationId}' is not an observation of this target, so nothing was moved. move_observation takes the observation_id record_observation returned.`,
              });
            const session = yield* sessionAttempts(worker.attemptId);
            if (!session.includes(row.attempt_id))
              return yield* new MutationError({
                reason: "unauthorized",
                detail: `${input.observationId} was recorded by another worker session (attempt ${row.attempt_id}). Only the session that recorded an observation may move it, while its attempt runs, so nothing was moved. If it sits on the wrong node, record what you found as an observation of your own, placed where it holds.`,
              });
            const placed = yield* surfaceOperations.placeObservation({
              targetId: worker.targetId,
              observationId: input.observationId,
              path: input.node,
              at,
            });
            if ("refused" in placed)
              return yield* new MutationError({
                reason: "invalid",
                detail: misplacedNodeRefusal({
                  node: placed.refused,
                  accepted: placed.accepted,
                  consequence: "Nothing was moved",
                  again: "Send move_observation again with one of them.",
                }),
              });
            const receipt = yield* surfaceOperations.placementReceipt({
              targetId: worker.targetId,
              observationId: input.observationId,
            });
            if (placed.from !== placed.to)
              yield* appendEvent({
                kind: "observation.moved",
                targetId: worker.targetId,
                callerScope: worker.callerScope,
                intentId: worker.intentId,
                attemptId: worker.attemptId,
                operation: "move_observation",
                operationId: null,
                subjectId: input.observationId,
                payload: {
                  observationId: input.observationId,
                  from: placed.from,
                  to: placed.to,
                },
                recordedAt: at,
              });
            const result: MoveObservationResult = {
              observationId: input.observationId,
              from: placed.from,
              to: placed.to,
              placed: placementLine({
                path: receipt?.path ?? placed.to,
                covers: receipt?.covers ?? 0,
                tested: receipt?.tested ?? 0,
                observationId: input.observationId,
              }),
            };
            return result;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** One call's receipt, in the transaction that made its result. */
  const insertObservationReceipt = (input: {
    readonly key: string;
    readonly callerScope: string;
    readonly operationId: string;
    readonly requestHash: string;
    readonly result: RecordObservationResult;
    readonly recordedAt: number;
  }) =>
    sql`INSERT INTO command_receipts (
      key, caller_scope, operation, operation_id, request_hash, result, created_at
    ) VALUES (
      ${input.key}, ${input.callerScope}, 'record_observation',
      ${input.operationId}, ${input.requestHash}, ${JSON.stringify(input.result)},
      ${input.recordedAt}
    )`.pipe(Effect.mapError(asDatabaseError("transaction")));

  /** The receipt key of one `record_observation` call, and its triage row's (F4). */
  const observationKey = (worker: AttemptCaller, operationId: string) =>
    `${worker.callerScope}:record_observation:${operationId}`;

  const recordObservation = Effect.fn("ObservationStore.recordObservation")(
    function* (caller: CallerContext, input: RecordObservationInput) {
      // The kind check first, so a planner round or a goal agent presenting a credential
      // here is told the one true thing: this is a worker's write. See
      // `attemptCallerOrFail` on why that may precede the receipt lookup.
      const worker = yield* attemptCallerOrFail(
        caller,
        "record an observation",
      );
      const recordedAt = yield* Clock.currentTimeMillis;
      const key = observationKey(worker, input.operationId);
      const requestHash = hashRequest(worker, input);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );

            if (Option.isSome(existing)) {
              const receipt = existing.value;
              if (receipt.request_hash !== requestHash) {
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used with different input`,
                });
              }
              const original = yield* replayResult(
                key,
                RecordObservationResult,
                receipt.result,
              );
              return { ...original, replayed: true };
            }

            yield* checkAttemptAuthority(worker);
            yield* refuseLoopbackAssets(worker, input);
            yield* refuseContradictingOperations(worker, input);
            yield* refuseMisplacedNode(worker, input);
            yield* refuseConnections(worker, input);

            const { result, treeChanges } = yield* insertObservation(
              worker,
              input,
              recordedAt,
            );
            yield* insertObservationReceipt({
              key,
              callerScope: worker.callerScope,
              operationId: input.operationId,
              requestHash,
              result,
              recordedAt,
            });
            return treeChanges.length === 0
              ? result
              : { ...result, treeChanges };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * The first half of a positive's `record_observation` (findings loop F4): the claim is
   * persisted as **triage running** under the call's operation id, in one short
   * transaction, and nothing else is written — no observation, no sequence, no event a
   * reader would take for one. The caller then runs the triager outside any transaction and
   * calls {@link settleTriage} with what it came to.
   *
   * What it answers:
   * - `replayed` — the call has a receipt: the positive was recorded (valid or pending)
   *   earlier, or before triage existed. The same result again; nothing is triaged.
   * - `running` — a triage of this very call is in flight: the caller waits for that one.
   * - `dismissed` — this call was dismissed: the same reason again, and no second triage.
   * - `started` — a new claim: its row is written and its triage is the caller's to run.
   *
   * The same operation id with other input is a `conflict`, as for any receipt. For a new
   * claim the attempt's authority is checked, then everything a recorded observation is
   * held to ({@link checkedObservation}) — so a worker is told about a bad address or an
   * unreadable URL before a triager is spent on the claim — then the strikes rule: a claim
   * whose cited requests overlap {@link MAX_TRIAGE_DISMISSALS} dismissed positives of this
   * attempt is refused outright.
   */
  const beginTriage = Effect.fn("ObservationStore.beginTriage")(function* (
    caller: CallerContext,
    input: RecordObservationInput,
  ) {
    const worker = yield* attemptCallerOrFail(caller, "record an observation");
    const at = yield* Clock.currentTimeMillis;
    const key = observationKey(worker, input.operationId);
    const requestHash = hashRequest(worker, input);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const conflict = new MutationError({
            reason: "conflict",
            detail: `operation ${input.operationId} was already used with different input`,
          });
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          if (Option.isSome(existing)) {
            if (existing.value.request_hash !== requestHash)
              return yield* conflict;
            const original = yield* replayResult(
              key,
              RecordObservationResult,
              existing.value.result,
            );
            return {
              _tag: "replayed" as const,
              result: { ...original, replayed: true },
            };
          }
          const rows = yield* sql<{
            id: string;
            request_hash: string;
            status: string;
            verdict_reason: string | null;
            dismissal: number | null;
          }>`SELECT id, request_hash, status, verdict_reason, dismissal
              FROM observation_triage WHERE operation_key = ${key}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const row = rows[0];
          if (row !== undefined) {
            if (row.request_hash !== requestHash) return yield* conflict;
            if (row.status === "dismissed")
              return {
                _tag: "dismissed" as const,
                triageId: row.id,
                reason: row.verdict_reason ?? "",
                dismissal: Number(row.dismissal ?? 1),
              };
            // `running`: its triage is in flight. (`valid` and `pending` have a receipt.)
            return { _tag: "running" as const, triageId: row.id };
          }

          yield* checkAttemptAuthority(worker);
          yield* checkedObservation(worker, input, true);
          yield* refuseLoopbackAssets(worker, input);
          yield* refuseContradictingOperations(worker, input);
          yield* refuseMisplacedNode(worker, input);
          yield* refuseConnections(worker, input);

          const claimKey = triageClaimKey(input.testedClaim);
          const counted = yield* dismissalCount(
            worker.attemptId,
            claimKey,
            (input.requests ?? []).map((request) => request.caidoId),
          );
          if (counted.count >= MAX_TRIAGE_DISMISSALS) {
            return yield* new MutationError({
              reason: "invalid",
              detail: TRIAGE_STRIKES_REFUSAL,
            });
          }

          const cursor = yield* bumpSequence(TRIAGE_SEQUENCE_NAME).pipe(
            Effect.mapError(lift("sequence_cursor", TRIAGE_SEQUENCE_NAME)),
          );
          const triageId = `tri_${cursor.value.toString().padStart(6, "0")}_${worker.attemptId}`;
          const requests = storedRequests(input);
          yield* sql`INSERT INTO observation_triage (
              id, target_id, intent_id, attempt_id, operation_key, operation_id,
              caller_scope, harness_session_id, worker_id, request_hash, claim_key,
              tested_claim, result_line, input, requests, status, created_at, updated_at
            ) VALUES (
              ${triageId}, ${worker.targetId}, ${worker.intentId}, ${worker.attemptId},
              ${key}, ${input.operationId}, ${worker.callerScope},
              ${worker.harnessSessionId}, ${worker.workerId}, ${requestHash},
              ${claimKey}, ${input.testedClaim}, ${input.resultLine},
              ${encodeTriageInput(input)}, ${JSON.stringify(requests)}, 'running',
              ${at}, ${at}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));
          yield* appendEvent({
            kind: "observation.triage.started",
            targetId: worker.targetId,
            callerScope: worker.callerScope,
            intentId: worker.intentId,
            attemptId: worker.attemptId,
            operation: "record_observation",
            operationId: input.operationId,
            subjectId: triageId,
            payload: {
              triageId,
              testedClaim: input.testedClaim,
              citedRequests: requests.length,
            },
            recordedAt: at,
          });
          return { _tag: "started" as const, triageId };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Every attempt of one worker's harness session, the given one first and the one that
   * opened the session last: an attempt that reopened a session (`continues_attempt_id`)
   * carries on the same worker's work, so what that worker was told and what it recorded
   * are read across all of them. Transaction-local.
   */
  const sessionAttempts = Effect.fnUntraced(function* (attemptId: string) {
    const chain = [attemptId];
    for (let hops = 0; hops < 64; hops += 1) {
      const rows = yield* sql<{
        continues_attempt_id: string | null;
      }>`SELECT continues_attempt_id FROM attempts
          WHERE id = ${chain.at(-1) ?? attemptId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      const before = rows[0]?.continues_attempt_id ?? null;
      if (before === null) break;
      chain.push(before);
    }
    return chain;
  });

  /**
   * The attempt a dismissal counts under, and its count: the attempt that opened the
   * harness session — an attempt that reopened it (`continues_attempt_id`) counts onto the
   * same rows, so the count survives a Resume. Transaction-local.
   *
   * A result's count is its own key's. An observation's counts the triager's dismissals of
   * the session's positives whose cited requests **overlap** `cited` (Follow-ups M, ful
   * R1-L1): a claim reworded over the same requests is the same claim, and a count per
   * wording let a worker start again at "1 of 3" by rewording; but a worker records a
   * control as a positive of its own, on its own requests, and a count over the whole
   * attempt let the dismissals of other claims use up a later control's checks. bit
   * compares ids, never what the requests show. Read from the dismissed rows themselves,
   * which keep the requests they cited, so dismissals from before this rule count too.
   */
  const dismissalCount = Effect.fnUntraced(function* (
    attemptId: string,
    claimKey: string,
    cited: readonly string[],
  ) {
    const chain = yield* sessionAttempts(attemptId);
    const root = chain.at(-1) ?? attemptId;
    if (claimKey.startsWith(RESULT_CLAIM_KEY_PREFIX)) {
      const counts = yield* sql<{
        count: number;
      }>`SELECT count FROM triage_dismissals
          WHERE attempt_id = ${root} AND claim_key = ${claimKey}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      return { root, chain, count: Number(counts[0]?.count ?? 0) };
    }
    const dismissed = yield* sql<{
      requests: string;
    }>`SELECT requests FROM observation_triage
        WHERE attempt_id IN ${sql.in(chain)} AND subject = 'observation'
          AND status = 'dismissed' AND dismissal IS NOT NULL`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const ids = new Set(cited);
    const count = dismissed.filter((row) =>
      citedIdsOf(row.requests).some((id) => ids.has(id)),
    ).length;
    return { root, chain, count };
  });

  /**
   * Marks a running claim dismissed by the triager: its reason kept on the row, and the
   * claim's dismissal count in its attempt one higher. Shared by an observation's claim
   * and a result's (findings loop F5); answers which dismissal of the claim this was.
   */
  const dismissTriageRow = Effect.fnUntraced(function* (
    row: TriageSettleRow,
    reason: string,
    at: number,
  ) {
    const own = yield* sql<{
      requests: string;
    }>`SELECT requests FROM observation_triage WHERE id = ${row.id}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const claim = yield* dismissalCount(
      row.attempt_id,
      row.claim_key,
      citedIdsOf(own[0]?.requests ?? "[]"),
    );
    const dismissal = claim.count + 1;
    yield* sql`INSERT INTO triage_dismissals (attempt_id, claim_key, count)
        VALUES (${claim.root}, ${row.claim_key}, 1)
        ON CONFLICT(attempt_id, claim_key) DO UPDATE SET count = count + 1`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    yield* sql`UPDATE observation_triage
        SET status = 'dismissed', verdict_reason = ${reason},
            decided_by = 'triager', dismissal = ${dismissal}, updated_at = ${at}
        WHERE id = ${row.id}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    yield* appendEvent({
      kind: "observation.triage.dismissed",
      targetId: row.target_id,
      intentId: row.intent_id,
      attemptId: row.attempt_id,
      callerScope: row.caller_scope,
      operation: "triage",
      operationId: row.operation_id,
      subjectId: row.id,
      payload: {
        triageId: row.id,
        ...(row.subject === "result" ? { subject: "result" } : {}),
        dismissal,
        testedClaim: row.tested_claim,
        decidedBy: "triager",
        reason,
      },
      recordedAt: at,
    });
    return dismissal;
  });

  /**
   * The second half of a positive's `record_observation` (findings loop F4): what its
   * triage came to, written once. Only a `running` claim is settled — a second settlement
   * (a verdict racing a stop, a restart's sweep) reads what the first one wrote and changes
   * nothing — and the answer is the claim's state either way.
   *
   * - `valid` — the observation is written now, with a sequence of now, so every reader
   *   sees it as new; the call's receipt is written with it.
   * - `pending` (`cause`) — the same, marked awaiting a check: recorded, and not lost.
   * - `dismissed` — no observation. The row stays as the triage record, and the claim's
   *   dismissal count in its attempt goes up by one.
   *
   * The attempt's authority is **not** checked again: the claim was accepted under it, and a
   * triage a Stop cut short must still be recorded after the attempt has settled.
   *
   * `kept` is the caller's second try, after storing the claim whole failed (round
   * graphids): why it failed. The claim is then stored with nothing that can be refused —
   * no asset links, node, connections or addressed questions — so it is on the operator's card, and
   * never left `running` with no check behind it.
   */
  const settleTriage = Effect.fn("ObservationStore.settleTriage")(function* (
    triageId: string,
    outcome:
      | { readonly status: "valid"; readonly reason: string | null }
      | {
          readonly status: "pending";
          readonly cause: TriageCause;
          readonly reason: string | null;
        }
      | { readonly status: "dismissed"; readonly reason: string },
    kept?: string,
  ) {
    const at = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* triageRowOrFail(triageId);
          if (row.status !== "running") return yield* settledTriageOf(row);
          // A positive result checked inside `end_attempt` (findings loop F5): no
          // observation is written for it — what settles is the attempt's own end.
          if (row.subject === "result")
            return yield* settleResultTriage(row, outcome, at);
          const input =
            kept === undefined
              ? yield* decodeTriageInput(row)
              : yield* decodeTriageInput(row).pipe(
                  Effect.map(bareClaim),
                  Effect.orElseSucceed(() => rowClaim(row)),
                );
          const base = {
            targetId: row.target_id,
            intentId: row.intent_id,
            attemptId: row.attempt_id,
          };
          if (outcome.status === "dismissed") {
            const dismissal = yield* dismissTriageRow(row, outcome.reason, at);
            return {
              _tag: "dismissed" as const,
              triageId,
              reason: outcome.reason,
              dismissal,
              ...base,
            };
          }
          const triage: NonNullable<RecordObservationResult["triage"]> =
            outcome.status === "valid"
              ? { status: "valid", detail: TRIAGE_VALID_DETAIL }
              : {
                  status: "pending",
                  cause: outcome.cause,
                  detail:
                    kept === undefined
                      ? triagePendingDetail(outcome.cause)
                      : `This positive is recorded for the operator to decide on, without its asset links, node, connections and addressed questions: bit could not store them (${kept}). Nothing waits on you: carry on, and do not record it again.`,
                };
          const { result, treeChanges } = yield* insertObservation(
            {
              callerScope: row.caller_scope,
              targetId: row.target_id,
              intentId: row.intent_id,
              attemptId: row.attempt_id,
              harnessSessionId: row.harness_session_id,
              workerId: row.worker_id,
            },
            input,
            at,
            { triage, since: Number(row.created_at) },
          );
          yield* insertObservationReceipt({
            key: row.operation_key,
            callerScope: row.caller_scope,
            operationId: row.operation_id,
            requestHash: row.request_hash,
            result,
            recordedAt: at,
          });
          yield* sql`UPDATE observation_triage
              SET status = ${outcome.status},
                  cause = ${outcome.status === "pending" ? outcome.cause : null},
                  verdict_reason = ${outcome.reason},
                  decided_by = ${outcome.status === "valid" ? "triager" : null},
                  observation_id = ${result.observationId}, updated_at = ${at}
              WHERE id = ${triageId}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          yield* appendEvent({
            kind:
              outcome.status === "valid"
                ? "observation.triage.valid"
                : "observation.triage.pending",
            ...base,
            callerScope: row.caller_scope,
            operation: "triage",
            operationId: row.operation_id,
            subjectId: triageId,
            payload: {
              triageId,
              observationId: result.observationId,
              testedClaim: row.tested_claim,
              ...(outcome.status === "pending" ? { cause: outcome.cause } : {}),
              ...(outcome.reason === null ? {} : { reason: outcome.reason }),
              decidedBy: outcome.status === "valid" ? "triager" : null,
            },
            recordedAt: at,
          });
          return {
            _tag: "recorded" as const,
            triageId,
            result,
            treeChanges,
            ...base,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Settles a claim a stopped server left `running` after its **valid** verdict, when the
   * worker has meanwhile sent the same claim again and that copy is recorded (round
   * graphids): the same attempt, the same claim over the same requests, begun later. Nothing is stored — a second
   * copy of one observation would count one positive twice — and the row is closed as one
   * that came to nothing (`dismissed`, by nobody, with no dismissal number, as a voided
   * result's is), its reason naming the observation that stands. Answers that observation's
   * id, or undefined when there is no such copy and the claim is the caller's to settle.
   */
  const voidResentTriage = Effect.fn("ObservationStore.voidResentTriage")(
    function* (triageId: string) {
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* triageRowOrFail(triageId);
            if (row.status !== "running" || row.subject !== "observation")
              return undefined;
            const copies = yield* sql<{
              observation_id: string;
            }>`SELECT other.observation_id AS observation_id
                FROM observation_triage AS other
                JOIN observation_triage AS own ON own.id = ${row.id}
               WHERE other.attempt_id = own.attempt_id
                 AND other.claim_key = own.claim_key
                 AND (SELECT json_group_array(id) FROM
                       (SELECT json_extract(value, '$.caidoId') AS id
                          FROM json_each(other.requests) ORDER BY id))
                   = (SELECT json_group_array(id) FROM
                       (SELECT json_extract(value, '$.caidoId') AS id
                          FROM json_each(own.requests) ORDER BY id))
                 AND other.subject = 'observation' AND other.id <> own.id
                 AND other.created_at >= own.created_at
                 AND other.status IN ('valid', 'pending')
                 AND EXISTS (SELECT 1 FROM triage_runs
                              WHERE triage_runs.triage_id = own.id
                                AND triage_runs.verdict = 'valid')
               ORDER BY other.created_at, other.id LIMIT 1`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            const recorded = copies[0]?.observation_id;
            if (recorded === undefined) return undefined;
            const reason = `Not stored a second time: the triager found this claim valid, bit could not store it then, and the worker sent it again. That copy is recorded as ${recorded}.`;
            yield* sql`UPDATE observation_triage
                SET status = 'dismissed', verdict_reason = ${reason},
                    decided_by = NULL, dismissal = NULL, updated_at = ${at}
                WHERE id = ${row.id}`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            yield* appendEvent({
              kind: "observation.triage.voided",
              targetId: row.target_id,
              intentId: row.intent_id,
              attemptId: row.attempt_id,
              callerScope: null,
              operation: "triage",
              operationId: row.operation_id,
              subjectId: row.id,
              payload: {
                triageId: row.id,
                subject: "observation",
                observationId: recorded,
                testedClaim: row.tested_claim,
                reason,
              },
              recordedAt: at,
            });
            return recorded;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** One triage row with what a settlement needs of it, or a refusal naming it. */
  const triageRowOrFail = Effect.fnUntraced(function* (triageId: string) {
    const rows =
      yield* sql<TriageSettleRow>`SELECT id, target_id, intent_id, attempt_id,
          operation_key, operation_id, caller_scope, harness_session_id, worker_id,
          request_hash, claim_key, tested_claim, result_line, input, status, verdict_reason,
          dismissal, observation_id, subject, decided_by, created_at
        FROM observation_triage WHERE id = ${triageId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
    const row = rows[0];
    if (row === undefined)
      return yield* new MutationError({
        reason: "invalid",
        detail: `no triage ${triageId} is recorded`,
      });
    return row;
  });

  /** A claim's input, as it was sent and stored. */
  const decodeTriageInput = (row: TriageSettleRow) =>
    Schema.decodeUnknownEffect(TriageInputJson)(row.input).pipe(
      Effect.mapError(
        (issue) =>
          new StoredRowError({
            table: "observation_triage",
            rowId: row.id,
            detail: `the stored claim no longer matches the contract: ${String(issue)}`,
            cause: issue,
          }),
      ),
    );

  /** What a claim that is no longer running came to, as {@link settleTriage} answers it. */
  const settledTriageOf = Effect.fnUntraced(function* (row: TriageSettleRow) {
    const base = {
      triageId: row.id,
      targetId: row.target_id,
      intentId: row.intent_id,
      attemptId: row.attempt_id,
    };
    if (row.status === "dismissed" && row.observation_id === null)
      return {
        _tag: "dismissed" as const,
        reason: row.verdict_reason ?? "",
        dismissal: Number(row.dismissal ?? 1),
        ...(row.subject === "result"
          ? { resultKind: (yield* intentKindFacts(row.intent_id)).kind }
          : {}),
        ...(isVoidedResult(row)
          ? { voidedBy: voidedByOf(row.decided_by) }
          : {}),
        ...base,
      };
    const receipt = yield* findReceipt(row.operation_key).pipe(
      Effect.mapError(lift("command_receipts", row.operation_key)),
    );
    // A settled result (findings loop F5): its call's answer is the attempt's end.
    if (row.subject === "result") {
      const input = yield* Schema.decodeUnknownEffect(EndInputJson)(
        row.input,
      ).pipe(Effect.orElseSucceed(() => undefined));
      return {
        _tag: "ended" as const,
        result: Option.isSome(receipt)
          ? yield* replayResult(
              row.operation_key,
              EndAttemptResult,
              receipt.value.result,
            )
          : {
              attemptId: row.attempt_id,
              verdict: input?.verdict ?? null,
              endedAt: 0,
              replayed: false,
              next: "This attempt had already ended when its result was checked. The result is recorded with the check it got.",
            },
        ...base,
      };
    }
    if (Option.isNone(receipt))
      return yield* new StoredRowError({
        table: "observation_triage",
        rowId: row.id,
        detail: "the claim was recorded, and its call's receipt is missing",
        cause: undefined,
      });
    const result = yield* replayResult(
      row.operation_key,
      RecordObservationResult,
      receipt.value.result,
    );
    return { _tag: "recorded" as const, result, ...base };
  });

  /**
   * A worker ends its own attempt (bug-forge C3, `end_attempt`): its verdict, its reason and
   * its handoff summary, once.
   *
   * Receipt first, as {@link recordObservation}: an exact retry under its operation id is
   * answered again with `replayed: true` and writes nothing, even after the attempt settled;
   * the same id with other input is a conflict. Then, for a new call: the attempt's
   * authority (running, its fence); **one end per attempt** — a second call under another
   * operation id is refused `conflict`, naming the first; the rules bit holds a worker to —
   * a reason; a verdict, unless the attempt is winding down; a handoff summary unless the
   * verdict is positive — and a positive verdict keeps none, even one given, since it hands
   * nothing on (bug-forge C3 fix 1, R06); and a positive verdict only over a positive
   * observation of this attempt (its own: another attempt's of the same intent does not
   * count, R02). All in one transaction with its receipt and its intent's history event, so a
   * refused call writes nothing and an end is never half-written.
   *
   * Settling is not done here. The run settles when its turn ends, and the chain step reads
   * the end from the row: so an attempt cut off mid-call is settled once, by whoever settles
   * it, with or without this row's end.
   */
  const recordAttemptEnd = Effect.fn("ObservationStore.recordAttemptEnd")(
    function* (caller: CallerContext, input: EndAttemptInput) {
      const ended = yield* endAttemptWith(caller, input, false);
      // Without triage every accepted end is written in the call.
      if (ended._tag === "ended") return ended.result;
      return yield* Effect.die(
        new Error("an untriaged end_attempt answered without an end"),
      );
    },
  );

  /**
   * `end_attempt` where a triager runs (findings loop F5): the same call, except that a
   * **positive result** of a fact-check or verification intent is not written yet. Its
   * claim is persisted as triage running under the call's operation id — exactly as a
   * positive observation's is ({@link beginTriage}) — and the caller runs the triager and
   * calls {@link settleTriage}, which writes the end when the result is valid or could not
   * be checked, and nothing when it is dismissed: the attempt then stays alive.
   *
   * What it answers: `ended` (written now, or a replay), `started` (a new result claim, its
   * triage the caller's to run), `running` (a triage of this very call is in flight) or
   * `dismissed` (this call was dismissed: the same reason again, never a second triage).
   */
  const beginAttemptEnd = Effect.fn("ObservationStore.beginAttemptEnd")(
    (caller: CallerContext, input: EndAttemptInput) =>
      endAttemptWith(caller, input, true),
  );

  /** What an `end_attempt` call's receipt and its result's triage row are keyed by. */
  const endRequestHash = (worker: AttemptCaller, input: EndAttemptInput) =>
    hashRequest(worker, {
      operationId: input.operationId,
      verdict: input.verdict ?? null,
      reason: input.reason,
      handoffSummary: input.handoffSummary ?? null,
      // Only when given (findings loop F1), so a receipt written before the field
      // existed still matches its own retry.
      ...(input.inconclusiveReason === undefined
        ? {}
        : { inconclusiveReason: input.inconclusiveReason }),
      // The constraint an end `constraint_prohibited` names (ST3b-2), for the same reason.
      ...(constraintIdOf(input) === null
        ? {}
        : { constraintId: constraintIdOf(input) }),
      // The result fields (findings loop F5), for the same reason.
      ...(input.findingResult === undefined
        ? {}
        : { findingResult: input.findingResult }),
      ...(input.factCheckResult === undefined
        ? {}
        : { factCheckResult: input.factCheckResult }),
      ...(input.verificationResult === undefined
        ? {}
        : { verificationResult: input.verificationResult }),
      ...(input.markerResults === undefined
        ? {}
        : { markerResults: input.markerResults }),
    });

  /** An intent's kind and what its kind declares, inside the caller's transaction. */
  const intentKindFacts = Effect.fnUntraced(function* (intentId: string) {
    const rows = yield* sql<{
      kind: string;
      question: string;
      statement: string | null;
    }>`SELECT kind, question, statement FROM intents WHERE id = ${intentId}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const kind = (rows[0]?.kind ?? "exploration") as IntentKind;
    const markers =
      kind !== "finding"
        ? []
        : yield* sql<{
            kind: MarkerKind;
            text: string;
          }>`SELECT kind, text FROM finding_intent_markers
              WHERE intent_id = ${intentId} ORDER BY position`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
    return {
      kind,
      question: rows[0]?.question ?? "",
      statement: rows[0]?.statement ?? null,
      markers: withMarkerIds(markers),
    };
  });

  /**
   * Everything a new end is held to, inside the caller's transaction, and what its write
   * needs: one end per attempt, the attempt's authority, a reason, a verdict (unless it is
   * winding down), **the result its intent's kind takes** (findings loop F5,
   * `endResultProblem` — where "markers absent" without a passing negative control is
   * refused), the inconclusive reason's pairing, a handoff summary, and a positive verdict
   * only over a positive observation of this attempt. A refusal writes nothing and leaves
   * the attempt running.
   */
  const checkedAttemptEnd = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: EndAttemptInput,
  ) {
    // One end per attempt: said before the authority check, which refuses an ended
    // attempt's writes as stale.
    const before = yield* attemptOrFail(worker.attemptId);
    if (before !== undefined && before.end_at !== null) {
      return yield* new MutationError({
        reason: "conflict",
        detail: `attempt ${worker.attemptId} was already ended with end_attempt (operation ${before.end_operation_id ?? "unknown"}, verdict ${before.end_verdict ?? "none"}); an attempt ends once, and nothing was changed`,
      });
    }
    const attempt = yield* checkAttemptAuthority(worker);
    /*
     * Refused while its own report is in flight (findings loop F6c): one this worker's
     * session submitted that is still with the triager, the reviewer or the operator, or
     * that is settled with its verdict not yet delivered. Any end — a wind-down's without a
     * verdict too. The worker waits with await_report_verdict or ends its turn, which
     * parks it; bit wakes the same session with the verdict.
     *
     * One verdict needs no reading first: an **acceptance**, when the end is Positive. The
     * end is what the acceptance asks for, so it is taken, and the verdict counts as
     * delivered with it (below). Any other end on an unread acceptance is refused like the
     * rest — the worker would be giving up a claim bit has already confirmed.
     */
    const session = yield* sessionAttempts(worker.attemptId);
    const held = yield* sql<{
      id: string;
      state: string;
    }>`SELECT reports.id, reports.state FROM report_submissions AS reports
        LEFT JOIN report_wakes AS wakes ON wakes.report_id = reports.id
        WHERE reports.attempt_id IN ${sql.in(session)}
          AND (reports.state IN ('received', 'triaging', 'reviewing', 'review_failed')
               OR (wakes.report_id IS NOT NULL AND wakes.delivered_at IS NULL
                   AND NOT (reports.state = 'accepted'
                            AND ${input.verdict === "positive" ? 1 : 0} = 1)))
        ORDER BY reports.created_at DESC, reports.id DESC LIMIT 1`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    if (held[0] !== undefined) {
      return yield* new MutationError({
        reason: "invalid",
        detail: reportHeldEndRefusal(held[0]),
      });
    }
    const reason = input.reason.trim();
    if (reason === "") {
      return yield* new MutationError({
        reason: "invalid",
        detail:
          "reason is empty: say in one paragraph why you end the attempt with this verdict, naming the observations it rests on. Nothing was recorded",
      });
    }
    const verdict = input.verdict ?? null;
    const windingDown = attempt.wind_down_at !== null;
    if (verdict === null && !windingDown) {
      return yield* new MutationError({
        reason: "invalid",
        detail:
          "verdict is missing: give positive, negative or inconclusive. Only while your goal winds down may an attempt end without one. Nothing was recorded",
      });
    }
    // The result, by the intent's kind (findings loop F5): none on an exploration
    // intent, the kind's own field otherwise, agreeing with the verdict — and markers
    // absent only over a negative control that held.
    const facts = yield* intentKindFacts(worker.intentId);
    const resultInput = {
      intentId: worker.intentId,
      kind: facts.kind,
      verdict,
      findingResult: input.findingResult,
      factCheckResult: input.factCheckResult,
      verificationResult: input.verificationResult,
      markerResults: input.markerResults,
      markers: facts.markers,
    };
    const resultProblem = endResultProblem(resultInput);
    if (resultProblem !== undefined) {
      return yield* new MutationError({
        reason: "invalid",
        detail: resultProblem,
      });
    }
    // The pairing rule (findings loop F1): an inconclusive verdict names its
    // reason; a positive or negative one, and an end without a verdict, carry none.
    const reasonProblem = inconclusiveReasonProblem(
      verdict,
      input.inconclusiveReason,
    );
    const summary = (input.handoffSummary ?? "").trim();
    const summaryMissing = verdict !== "positive" && summary === "";
    if (reasonProblem !== undefined) {
      return yield* new MutationError({
        reason: "invalid",
        // Both at once when the summary is missing too (live, findings loop F1: a
        // worker told of one, then of the other, spent two calls on it).
        detail: `${attemptEndReasonRefusal(reasonProblem, verdict)}${summaryMissing ? `. handoff_summary is missing too — add it in that same call: ${handoffSummaryNeed(verdict)}` : ""}`,
      });
    }
    if (summaryMissing) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `handoff_summary is missing: ${handoffSummaryNeed(verdict)}. Nothing was recorded`,
      });
    }
    // `constraint_prohibited` names the constraint, and nothing else does (surface tree
    // ST3b-2): the id is what the Constraints view counts a rule's blocked intents by, and
    // what a retirement tells the next round.
    const constraintId = constraintIdOf(input);
    const prohibited = input.inconclusiveReason === "constraint_prohibited";
    if (prohibited !== (constraintId !== null)) {
      return yield* new MutationError({
        reason: "invalid",
        detail: prohibited
          ? `constraint_id is missing: an end with inconclusive_reason constraint_prohibited names the approved constraint that forbids what the test needs, by its id as your CONSTRAINTS list or read_constraints prints it. ${END_NOT_RECORDED} with constraint_id added`
          : `constraint_id was given with ${input.inconclusiveReason === undefined ? "no inconclusive_reason" : `inconclusive_reason ${input.inconclusiveReason}`}: it belongs only to constraint_prohibited. Remove constraint_id, or — if a constraint is what stopped you — end with verdict inconclusive and inconclusive_reason constraint_prohibited. ${END_NOT_RECORDED}`,
      });
    }
    if (constraintId !== null) {
      const named = yield* sql<{
        status: string;
      }>`SELECT status FROM constraints
          WHERE id = ${constraintId} AND target_id = ${worker.targetId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      if (named[0]?.status !== "approved") {
        return yield* new MutationError({
          reason: "invalid",
          detail: `constraint_id '${constraintId}' is not an approved constraint of this target${named[0]?.status === "retired" ? ": it was retired and no longer applies, so it does not stop you" : ""}. Name one by its id as your CONSTRAINTS list or read_constraints prints it. ${END_NOT_RECORDED}`,
        });
      }
    }
    if (verdict === "positive") {
      /*
       * A finding intent is confirmed only by a report bit's reviewer accepted (findings
       * loop F6b-1): a Positive end needs one. The intent's accepted report counts
       * whoever submitted it (F6c): a worker woken with an acceptance ends Positive on it
       * — the same session under a new attempt, or another worker of the intent. One the
       * intent already completed on belongs to its earlier life (`acceptedReportOfIntent`).
       * Otherwise the refusal names the report still under review, or says to submit one.
       * A wind-down's end without a verdict, a Negative and an Inconclusive end are not
       * held to it.
       */
      const reports =
        facts.kind === "finding"
          ? yield* sql<{
              id: string;
              state: string;
            }>`SELECT id, state FROM report_submissions
            WHERE attempt_id IN ${sql.in(session)}
               OR (intent_id = ${worker.intentId} AND state = 'accepted'
                   AND settled_at > COALESCE(
                     (SELECT MAX(recorded_at) FROM events
                       WHERE subject_id = ${worker.intentId}
                         AND kind = 'intent.completed'), 0))
            ORDER BY (state = 'accepted') DESC, created_at DESC, id DESC`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            )
          : [];
      const accepted = reports[0]?.state === "accepted";
      /*
       * A positive observation of this attempt — or, on a finding intent, of an attempt
       * whose session it carries on (F6c): a worker parked on its report and woken as a
       * new attempt recorded its positive before it was parked. An accepted report stands
       * for it altogether: the reviewer accepted the claim on its cited evidence.
       */
      const positives = accepted
        ? [{ n: 1 }]
        : yield* sql<{
            n: number;
          }>`SELECT COUNT(*) AS n FROM counted_observations AS observations
          WHERE attempt_id IN ${sql.in(
            facts.kind === "finding" ? session : [worker.attemptId],
          )} AND outcome = 'positive'`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
      if ((positives[0]?.n ?? 0) === 0) {
        return yield* new MutationError({
          reason: "invalid",
          detail:
            "a positive verdict needs at least one positive observation recorded in this attempt, and it has none. Record the observation that confirms the claim with record_observation first, or end with negative or inconclusive. Nothing was recorded",
        });
      }
      if (facts.kind === "finding" && !accepted) {
        return yield* new MutationError({
          reason: "invalid",
          detail: positiveFindingEndRefusal(reports[0]),
        });
      }
      /*
       * An acceptance its worker never read is delivered by this end (F6c): the worker
       * ended Positive on it, which is all the verdict asked, so nobody is woken for it.
       * Recorded as its own call's answer (`await`), in the end's transaction.
       */
      if (facts.kind === "finding") {
        const at = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE report_wakes
            SET delivered_at = ${at}, delivered_to_attempt_id = ${worker.attemptId},
                delivered_by = 'await'
            WHERE intent_id = ${worker.intentId} AND verdict = 'accepted'
              AND delivered_at IS NULL`.pipe(
          Effect.mapError(asDatabaseError("transaction")),
        );
        yield* sql`UPDATE report_submissions SET told_at = ${at}
            WHERE intent_id = ${worker.intentId} AND state = 'accepted'
              AND told_at IS NULL`.pipe(
          Effect.mapError(asDatabaseError("transaction")),
        );
      }
    }
    const result = endResultOf(resultInput);
    /*
     * *Markers absent* rests on stored requests (F5 review 1, L7): at least one
     * observation of this attempt — or of one whose session it reopened — cites at least
     * one. Checked last, so a worker is told about a failed control or a missing marker
     * first; the refusal names the inconclusive end that is honest without one.
     */
    if (facts.kind === "finding" && result === "markers_absent") {
      const cited = yield* sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM observation_requests
          JOIN counted_observations AS observations
            ON observations.id = observation_requests.observation_id
          WHERE observations.attempt_id IN ${sql.in(
            yield* sessionAttempts(worker.attemptId),
          )}`.pipe(Effect.mapError(asDatabaseError("transaction")));
      if ((cited[0]?.n ?? 0) === 0) {
        return yield* new MutationError({
          reason: "invalid",
          detail: MARKERS_ABSENT_UNCITED_REFUSAL,
        });
      }
    }
    return {
      facts,
      verdict,
      reason,
      summary,
      windingDown,
      windDownWhy: attempt.wind_down_why,
      chainIndex: attempt.chain_index,
      result,
    };
  });

  /**
   * Writes an accepted end: the attempt's end columns, the call's receipt and the intent's
   * history event, in the caller's transaction. Never over an end already on the row.
   */
  const writeAttemptEnd = Effect.fnUntraced(function* (
    worker: {
      readonly callerScope: string;
      readonly targetId: string;
      readonly intentId: string;
      readonly attemptId: string;
    },
    input: EndAttemptInput,
    checked: {
      readonly verdict: AttemptVerdict | null;
      readonly reason: string;
      readonly summary: string;
      readonly windingDown: boolean;
      /** Why the attempt winds down, when it does: the goal's reason, or `compactions`. */
      readonly windDownWhy: string | null;
      readonly chainIndex: number | null;
      readonly result: AttemptResult | null;
    },
    write: {
      readonly key: string;
      readonly requestHash: string;
      readonly endedAt: number;
    },
  ) {
    const { verdict } = checked;
    // Never beside an end with no verdict (F5 review 1, L3): `endResultProblem` refuses
    // that call, and this holds it for an end written any other way.
    const markerResults =
      verdict === null ||
      input.markerResults === undefined ||
      input.markerResults.length === 0
        ? null
        : JSON.stringify(input.markerResults);
    yield* sql`UPDATE attempts
      SET end_at = ${write.endedAt}, end_verdict = ${verdict},
          end_reason = ${checked.reason},
          end_summary = ${verdict === "positive" ? null : checked.summary},
          end_operation_id = ${input.operationId},
          end_inconclusive_reason = ${input.inconclusiveReason ?? null},
          end_constraint_id = ${constraintIdOf(input)},
          end_result = ${checked.result}, end_marker_results = ${markerResults}
      WHERE id = ${worker.attemptId} AND end_at IS NULL`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    // Positives of the intent nobody has checked yet (findings loop F4) — and a positive
    // result the triager could not check (F5): while there is one the intent is held
    // open, and the answer says so rather than "which completes the intent".
    // A report under review holds it the same way (findings loop F6b-1).
    // Said as what it is (F6b-2 review 1, L4): a report still under review, or one whose
    // review failed and which the operator decides, is not a positive awaiting triage.
    const unchecked = yield* sql<{
      positives: number;
      reviewing: number;
      with_operator: number;
    }>`SELECT (SELECT COUNT(*) FROM observation_triage
        WHERE intent_id = ${worker.intentId}
          AND status IN ('running', 'pending')) AS positives,
        (SELECT COUNT(*) FROM report_submissions
          WHERE intent_id = ${worker.intentId}
            AND state IN ('received', 'triaging', 'reviewing')) AS reviewing,
        (SELECT COUNT(*) FROM report_submissions
          WHERE intent_id = ${worker.intentId}
            AND state = 'review_failed') AS with_operator`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const awaitingTriage = Number(unchecked[0]?.positives ?? 0);
    const heldByReports = {
      underReview: Number(unchecked[0]?.reviewing ?? 0),
      withOperator: Number(unchecked[0]?.with_operator ?? 0),
    };
    const reportsHold =
      heldByReports.underReview + heldByReports.withOperator > 0;
    const result: EndAttemptResult = {
      attemptId: worker.attemptId,
      verdict,
      endedAt: write.endedAt,
      replayed: false,
      next: attemptEndNext(
        verdict,
        awaitingTriage,
        checked.windDownWhy,
        input.inconclusiveReason === "constraint_prohibited",
        heldByReports,
      ),
    };
    yield* sql`INSERT INTO command_receipts (
      key, caller_scope, operation, operation_id, request_hash, result, created_at
    ) VALUES (
      ${write.key}, ${worker.callerScope}, 'end_attempt', ${input.operationId},
      ${write.requestHash}, ${JSON.stringify(result)}, ${write.endedAt}
    )`.pipe(Effect.mapError(asDatabaseError("transaction")));
    /*
     * A check of an operator fact that disagreed with it (surface tree ST4): `not_confirmed`
     * with a negative verdict — an inconclusive one could not decide — marks the fact the
     * intent names contradicted, in this end's transaction, with the end's reason as its
     * one line. Nothing else follows from a result: a confirmed check approves nothing and
     * clears no mark; the operator decides. The workers the fact reaches are told once the
     * end is announced (`RunSupervisor`, from `AttemptEnds`).
     */
    if (checked.result === "not_confirmed" && verdict === "negative") {
      const named = yield* sql<{
        fact_id: string | null;
        facts_revision: number | null;
      }>`SELECT i.fact_id AS fact_id, a.facts_revision AS facts_revision
          FROM intents AS i JOIN attempts AS a ON a.intent_id = i.id
          WHERE a.id = ${worker.attemptId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      const factId = named[0]?.fact_id ?? null;
      // Only the words it checked (ST4 fix 1, RV-M2): a fact the operator edited since the
      // attempt was told it is not marked, and the end records that it disagreed with an
      // earlier one. The words it checked are those of the facts revision it was told
      // (ST4b, RV2-L1), which a Resume, a continuation or a replacement keeps from the
      // attempt it carries on.
      if (factId !== null) {
        const marked = yield* factOperations.markContradictedWithin({
          targetId: worker.targetId,
          factId,
          attemptId: worker.attemptId,
          intentId: worker.intentId,
          reason: checked.reason,
          at: write.endedAt,
          toldRevision: named[0]?.facts_revision ?? null,
        });
        if (marked === "outdated")
          yield* sql`UPDATE attempts SET end_outdated_fact_id = ${factId}
              WHERE id = ${worker.attemptId}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
      }
    }
    // The intent's history line (subject: the intent), as the chain's events are.
    yield* appendEvent({
      kind: "intent.attempt_ended",
      targetId: worker.targetId,
      callerScope: worker.callerScope,
      intentId: null,
      attemptId: null,
      operation: "end_attempt",
      operationId: input.operationId,
      subjectId: worker.intentId,
      payload: {
        intentId: worker.intentId,
        attemptId: worker.attemptId,
        index: checked.chainIndex,
        verdict,
        ...(input.inconclusiveReason === undefined
          ? {}
          : { inconclusiveReason: input.inconclusiveReason }),
        ...(constraintIdOf(input) === null
          ? {}
          : { constraintId: constraintIdOf(input) }),
        // The result it gave beside the verdict (findings loop F5), when its kind takes one.
        ...(checked.result === null ? {} : { result: checked.result }),
        windingDown: checked.windingDown,
        // Whose wind-down it was (PC review 1, PC-4): bit's own for the session's
        // compactions goes on to the next worker, the goal's leaves the intent Paused.
        ...(checked.windDownWhy === null
          ? {}
          : { windDownWhy: checked.windDownWhy }),
        // Only when the intent is held (F4 review 1, N1): its history line then
        // does not say a Positive end completes it.
        ...(awaitingTriage > 0 ? { awaitingTriage } : {}),
        // The reports of the intent that hold it too (F6b-2 review 1, L4).
        ...(reportsHold ? { heldByReports } : {}),
      },
      recordedAt: write.endedAt,
    });
    return result;
  });

  /** The request ids one stored citation list names; none when it does not read. */
  const citedIdsOf = (requests: string): string[] => {
    try {
      const parsed: unknown = JSON.parse(requests);
      return Array.isArray(parsed)
        ? parsed.flatMap((each: unknown) =>
            typeof each === "object" &&
            each !== null &&
            typeof (each as { caidoId?: unknown }).caidoId === "string"
              ? [(each as { caidoId: string }).caidoId]
              : [],
          )
        : [];
    } catch {
      return [];
    }
  };

  /** What a positive result claims, as its triager reads it. */
  const resultClaim = (
    facts: {
      readonly kind: IntentKind;
      readonly question: string;
      readonly statement: string | null;
    },
    result: AttemptResult,
  ): string =>
    facts.kind === "fact_check"
      ? `Fact check ${result}: ${(facts.statement ?? facts.question).trim()}`
      : `Verification ${result}: ${facts.question.trim()}`;

  const endAttemptWith = (
    caller: CallerContext,
    input: EndAttemptInput,
    triaged: boolean,
  ) =>
    Effect.gen(function* () {
      const worker = yield* attemptCallerOrFail(caller, "end an attempt");
      const endedAt = yield* Clock.currentTimeMillis;
      const key = `${worker.callerScope}:end_attempt:${input.operationId}`;
      const requestHash = endRequestHash(worker, input);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const conflict = new MutationError({
              reason: "conflict",
              detail: `operation ${input.operationId} was already used with different input; your attempt's end stands as first recorded`,
            });
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              if (existing.value.request_hash !== requestHash)
                return yield* conflict;
              const original = yield* replayResult(
                key,
                EndAttemptResult,
                existing.value.result,
              );
              return {
                _tag: "ended" as const,
                result: { ...original, replayed: true },
              };
            }
            // A result claim this very call already opened (findings loop F5): its
            // triage is joined, or its dismissal answered again — never a second triage.
            if (triaged) {
              const rows = yield* sql<{
                id: string;
                request_hash: string;
                status: string;
                verdict_reason: string | null;
                dismissal: number | null;
                observation_id: string | null;
                subject: string;
                decided_by: string | null;
              }>`SELECT id, request_hash, status, verdict_reason, dismissal,
                    observation_id, subject, decided_by
                  FROM observation_triage WHERE operation_key = ${key}`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
              const row = rows[0];
              if (row !== undefined) {
                if (row.request_hash !== requestHash) return yield* conflict;
                if (row.status === "dismissed")
                  return {
                    _tag: "dismissed" as const,
                    triageId: row.id,
                    reason: row.verdict_reason ?? "",
                    dismissal: Number(row.dismissal ?? 1),
                    resultKind: (yield* intentKindFacts(worker.intentId)).kind,
                    ...(isVoidedResult(row)
                      ? { voidedBy: voidedByOf(row.decided_by) }
                      : {}),
                  };
                if (row.status === "running")
                  return { _tag: "running" as const, triageId: row.id };
                // Settled while the attempt was no longer running: there was no end
                // of this attempt left to write.
                return yield* new MutationError({
                  reason: "stale",
                  detail: `attempt ${worker.attemptId} had already ended when its result was checked; nothing was changed`,
                });
              }
            }
            /*
             * One result of an attempt is checked at a time (F5 review 1, L2). A second
             * `end_attempt` under a **new** operation id, sent while the first call's
             * result is with the triager, used to start a second triage: two rows, two
             * triager runs, and an answer about an attempt "already ended". An attempt
             * ends once, and a second end under another operation id is a conflict that
             * names the first (bug-forge C3) — so this one is refused the same way, and
             * told how to get the first call's answer. A retry under the **same**
             * operation id joined the check above and never comes here.
             */
            const checking = yield* sql<{
              operation_id: string;
            }>`SELECT operation_id FROM observation_triage
                WHERE attempt_id = ${worker.attemptId} AND subject = 'result'
                  AND status = 'running' LIMIT 1`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            if (checking[0] !== undefined) {
              return yield* new MutationError({
                reason: "conflict",
                detail: resultCheckRunningRefusal(checking[0].operation_id),
              });
            }
            const checked = yield* checkedAttemptEnd(worker, input);
            if (
              triaged &&
              checked.result !== null &&
              resultIsTriaged(checked.facts.kind, checked.result)
            ) {
              // What the triager checks it against: the requests this attempt's own
              // standing positive observations cite, each once, in the order cited.
              const cited = yield* sql<{
                caido_id: string;
                kind: "sent" | "referenced";
                why_not_replayed: string | null;
                identifies: string | null;
              }>`SELECT observation_requests.caido_id AS caido_id,
                    observation_requests.kind AS kind,
                    observation_requests.why_not_replayed AS why_not_replayed,
                    observation_requests.identifies AS identifies
                  FROM observation_requests
                  JOIN counted_observations AS observations
                    ON observations.id = observation_requests.observation_id
                  WHERE observations.attempt_id = ${worker.attemptId}
                    AND observations.outcome = 'positive'
                  ORDER BY observations.sequence, observation_requests.position`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
              const seen = new Set<string>();
              const requests: StoredCitedRequest[] = [];
              for (const each of cited) {
                if (seen.has(each.caido_id)) {
                  // One observation may cite as plain what another marks as an identity
                  // request (Follow-ups M): the mark is kept.
                  const at = requests.findIndex(
                    (request) => request.caidoId === each.caido_id,
                  );
                  const known = requests[at];
                  if (
                    known !== undefined &&
                    known.identifies === undefined &&
                    each.identifies !== null
                  )
                    requests[at] = { ...known, identifies: each.identifies };
                  continue;
                }
                seen.add(each.caido_id);
                requests.push({
                  caidoId: each.caido_id,
                  kind: each.kind,
                  whyNotReplayed: each.why_not_replayed,
                  ...(each.identifies === null
                    ? {}
                    : { identifies: each.identifies }),
                });
              }
              if (requests.length === 0) {
                return yield* new MutationError({
                  reason: "invalid",
                  detail: `a '${checked.result}' result is checked against the stored proxy requests your positive observations of this attempt cite, and they cite none. Nothing was recorded and your attempt is still running. Record the observation that shows it with record_observation, citing the request in requests, then call end_attempt again under the same operation_id`,
                });
              }
              const testedClaim = resultClaim(checked.facts, checked.result);
              // Its own namespace: an observation worded the same shares no count (N4).
              const claimKey = resultClaimKey(testedClaim);
              const counted = yield* dismissalCount(
                worker.attemptId,
                claimKey,
                [],
              );
              if (counted.count >= MAX_RESULT_DISMISSALS) {
                return yield* new MutationError({
                  reason: "invalid",
                  detail: resultStrikesRefusal(checked.facts.kind),
                });
              }
              /*
               * The same-evidence guard (F5 review 1, F2): a dismissed result sent again
               * over **the same requests, in the same harness session** starts no triage.
               * Seen live: the same requests sent again with a reason that set one clause
               * of the statement aside were ruled valid, and a weak triager's verdict on
               * identical evidence is not stable from run to run either. So a call whose
               * every cited request id was already under a dismissed check of this result
               * — in this attempt or one whose session it reopened — is refused: the
               * worker is told the statement is fixed and what it can still do.
               *
               * That is all it stops (F5 review 2, L1), and on purpose. It compares
               * request ids, because bit never reads the proxy and cannot compare what
               * two requests show. A worker that cites one more request — new evidence,
               * or the same request replayed under a new id — is checked again, over the
               * old requests and the new one together; and the chain's next worker, in a
               * session of its own, gets a fresh check. So the guard is a filter behind
               * the fixed statement, which is what stops a narrowed claim: it saves a
               * triager run and a strike on the literal re-send, and it can never refuse
               * an honest retry.
               */
              const earlier = yield* sql<{
                requests: string;
              }>`SELECT requests FROM observation_triage
                  WHERE attempt_id IN ${sql.in(counted.chain)}
                    AND subject = 'result' AND status = 'dismissed'
                    AND claim_key = ${claimKey}
                    AND NOT ${sql.literal(VOIDED_RESULT_SQL)}`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
              const dismissedOver = new Set(
                earlier.flatMap((row) => citedIdsOf(row.requests)),
              );
              if (
                earlier.length > 0 &&
                requests.every((each) => dismissedOver.has(each.caidoId))
              ) {
                return yield* new MutationError({
                  reason: "invalid",
                  detail: resultSameEvidenceRefusal(checked.facts.kind),
                });
              }
              const cursor = yield* bumpSequence(TRIAGE_SEQUENCE_NAME).pipe(
                Effect.mapError(lift("sequence_cursor", TRIAGE_SEQUENCE_NAME)),
              );
              const triageId = `tri_${cursor.value.toString().padStart(6, "0")}_${worker.attemptId}`;
              yield* sql`INSERT INTO observation_triage (
                  id, target_id, intent_id, attempt_id, operation_key, operation_id,
                  caller_scope, harness_session_id, worker_id, request_hash, claim_key,
                  tested_claim, result_line, input, requests, status, subject,
                  created_at, updated_at
                ) VALUES (
                  ${triageId}, ${worker.targetId}, ${worker.intentId},
                  ${worker.attemptId}, ${key}, ${input.operationId},
                  ${worker.callerScope}, ${worker.harnessSessionId},
                  ${worker.workerId}, ${requestHash}, ${claimKey}, ${testedClaim},
                  ${checked.reason}, ${encodeEndInput(input)},
                  ${JSON.stringify(requests)}, 'running', 'result', ${endedAt},
                  ${endedAt}
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
              yield* appendEvent({
                kind: "observation.triage.started",
                targetId: worker.targetId,
                callerScope: worker.callerScope,
                intentId: worker.intentId,
                attemptId: worker.attemptId,
                operation: "end_attempt",
                operationId: input.operationId,
                subjectId: triageId,
                payload: {
                  triageId,
                  subject: "result",
                  testedClaim,
                  citedRequests: requests.length,
                },
                recordedAt: endedAt,
              });
              return { _tag: "started" as const, triageId };
            }
            const result = yield* writeAttemptEnd(worker, input, checked, {
              key,
              requestHash,
              endedAt,
            });
            return { _tag: "ended" as const, result };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    });

  /**
   * Settles a **result** claim (findings loop F5): what the triage of a positive
   * fact-check or verification result came to.
   *
   * - `valid` / `pending` — the attempt's end is written now, as `end_attempt` would have
   *   written it, unless the attempt already has one — also when a Stop or a server stop
   *   settled the attempt while the check ran (F5 review 1, F1); the row is settled
   *   resting on the attempt's newest standing positive observation. A pending one holds
   *   its intent open like any unchecked positive, and waits for the operator.
   * - `dismissed` — nothing is written to the attempt: it stays alive, the row keeps the
   *   reason, and the result's dismissal count in the attempt goes up by one.
   */
  const settleResultTriage = Effect.fnUntraced(function* (
    row: TriageSettleRow,
    outcome:
      | { readonly status: "valid"; readonly reason: string | null }
      | {
          readonly status: "pending";
          readonly cause: TriageCause;
          readonly reason: string | null;
        }
      | { readonly status: "dismissed"; readonly reason: string },
    at: number,
  ) {
    const base = {
      triageId: row.id,
      targetId: row.target_id,
      intentId: row.intent_id,
      attemptId: row.attempt_id,
    };
    const facts = yield* intentKindFacts(row.intent_id);
    const anchors = yield* sql<{
      id: string;
    }>`SELECT id FROM counted_observations
        WHERE attempt_id = ${row.attempt_id} AND outcome = 'positive'
        ORDER BY sequence DESC LIMIT 1`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const anchor = anchors[0]?.id;
    /*
     * A result with no positive observation left under it does not stand — and is not
     * **dismissed** either (F5 review 1, N3). The observation it rested on was dismissed
     * while the result was checked, by the operator's Dismiss or by a re-check: that is
     * not the triager's verdict on the result. So the row is voided — who dismissed the
     * observation, no dismissal number — the worker's three are untouched, and the
     * refusal it reads says whose decision it was. (A real dismissal of the result is
     * the triager's and is handled below, whatever happened to the observation.)
     */
    if (outcome.status !== "dismissed" && anchor === undefined) {
      const by = yield* sql<{
        decided_by: string | null;
        verdict_reason: string | null;
      }>`SELECT decided_by, verdict_reason FROM observation_triage
          WHERE attempt_id = ${row.attempt_id} AND subject = 'observation'
            AND status = 'dismissed' AND observation_id IS NOT NULL
          ORDER BY updated_at DESC, id DESC LIMIT 1`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      const voidedBy = voidedByOf(by[0]?.decided_by ?? null);
      const reason = `Not checked to its end: the positive observation this result rested on was dismissed by ${voidedBy === "operator" ? "the operator" : "a re-check of the triager's"} while the result was with the triager${(by[0]?.verdict_reason ?? "").trim() === "" ? "." : ` (${(by[0]?.verdict_reason ?? "").trim()})`}`;
      yield* sql`UPDATE observation_triage
          SET status = 'dismissed', verdict_reason = ${reason},
              decided_by = ${voidedBy}, dismissal = NULL, updated_at = ${at}
          WHERE id = ${row.id}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      yield* appendEvent({
        // Its own kind (F5 review 2, N2): it was recorded as `…dismissed` with a
        // `voided` flag, and every reader of the kind told it as the triager's
        // dismissal — "1 of 3", "the worker may fix its evidence".
        kind: "observation.triage.voided",
        targetId: row.target_id,
        intentId: row.intent_id,
        attemptId: row.attempt_id,
        callerScope: row.caller_scope,
        operation: "triage",
        operationId: row.operation_id,
        subjectId: row.id,
        payload: {
          triageId: row.id,
          subject: "result",
          testedClaim: row.tested_claim,
          // Who dismissed the observation it rested on — not who dismissed the result.
          decidedBy: voidedBy,
          reason,
        },
        recordedAt: at,
      });
      return {
        _tag: "dismissed" as const,
        reason,
        // No dismissal of the result was counted; the number is not said.
        dismissal: 0,
        resultKind: facts.kind,
        voidedBy,
        ...base,
      };
    }
    const settled = outcome;
    if (settled.status === "dismissed") {
      const dismissal = yield* dismissTriageRow(row, settled.reason, at);
      return {
        _tag: "dismissed" as const,
        reason: settled.reason,
        dismissal,
        resultKind: facts.kind,
        ...base,
      };
    }
    yield* sql`UPDATE observation_triage
        SET status = ${settled.status},
            cause = ${settled.status === "pending" ? settled.cause : null},
            verdict_reason = ${settled.reason},
            decided_by = ${settled.status === "valid" ? "triager" : null},
            observation_id = ${anchor ?? null}, updated_at = ${at}
        WHERE id = ${row.id}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    const input = yield* Schema.decodeUnknownEffect(EndInputJson)(
      row.input,
    ).pipe(
      Effect.mapError(
        (issue) =>
          new StoredRowError({
            table: "observation_triage",
            rowId: row.id,
            detail: `the stored end no longer matches the contract: ${String(issue)}`,
            cause: issue,
          }),
      ),
    );
    const attempt = yield* attemptOrFail(row.attempt_id);
    const verdict = input.verdict ?? null;
    /*
     * The end is written whether or not the attempt is still running (F5 review 1, F1). A
     * Stop, or a server that stopped, settles the attempt before the cut-short check is
     * recorded pending; the worker's end was accepted by every rule and only its check is
     * outstanding, so it is recorded with the claim — as a positive observation whose
     * triage a Stop cut short is recorded (F4). Without it the claim would wait on the
     * operator's card over an attempt that gave no result, and nothing they chose there
     * could count.
     */
    const result: EndAttemptResult =
      attempt !== undefined && attempt.end_at === null
        ? yield* writeAttemptEnd(
            {
              callerScope: row.caller_scope,
              targetId: row.target_id,
              intentId: row.intent_id,
              attemptId: row.attempt_id,
            },
            input,
            {
              verdict,
              reason: input.reason.trim(),
              summary: (input.handoffSummary ?? "").trim(),
              windingDown: attempt.wind_down_at !== null,
              windDownWhy: attempt.wind_down_why,
              chainIndex: attempt.chain_index,
              result: endResultOf({
                intentId: row.intent_id,
                kind: facts.kind,
                verdict,
                findingResult: input.findingResult,
                factCheckResult: input.factCheckResult,
                verificationResult: input.verificationResult,
                markers: [],
              }),
            },
            {
              key: row.operation_key,
              requestHash: row.request_hash,
              endedAt: at,
            },
          )
        : {
            attemptId: row.attempt_id,
            verdict,
            endedAt: at,
            replayed: false,
            next: "This attempt had already ended when its result was checked. The result is recorded with the check it got.",
          };
    yield* appendEvent({
      kind:
        settled.status === "valid"
          ? "observation.triage.valid"
          : "observation.triage.pending",
      ...base,
      callerScope: row.caller_scope,
      operation: "triage",
      operationId: row.operation_id,
      subjectId: row.id,
      payload: {
        triageId: row.id,
        subject: "result",
        observationId: anchor ?? null,
        testedClaim: row.tested_claim,
        ...(settled.status === "pending" ? { cause: settled.cause } : {}),
        ...(settled.reason === null ? {} : { reason: settled.reason }),
        decidedBy: settled.status === "valid" ? "triager" : null,
      },
      recordedAt: at,
    });
    return { _tag: "ended" as const, result, ...base };
  });

  const findAssetByIdentity = SqlSchema.findOneOption({
    Request: Schema.Struct({
      targetId: Schema.String,
      kind: Schema.String,
      identity: Schema.String,
    }),
    Result: Schema.Struct({ id: Schema.String, first_seen_at: Schema.Finite }),
    execute: (request) =>
      sql`SELECT id, first_seen_at FROM assets
          WHERE target_id = ${request.targetId}
            AND kind = ${request.kind}
            AND identity = ${request.identity}`,
  });

  const countDiscoveries = SqlSchema.findOne({
    Request: Schema.String,
    Result: CountRow,
    execute: (assetId) =>
      sql`SELECT COUNT(*) AS value FROM asset_discoveries
          WHERE asset_id = ${assetId}`,
  });

  /**
   * A declared operation reduced against the asset that carries it (surface tree ST1):
   * undefined when none was declared, a refusal for a key that does not read or for one on
   * a host — a host is a service, and an operation is one request to it.
   */
  const declaredOperation = (
    operation: AssetOperationInput | undefined,
    identity: AssetIdentity,
  ): OperationIdentity | AssetIdentityRefusal | undefined => {
    if (operation === undefined) return undefined;
    if (identity.kind === "host") {
      return {
        _tag: "refused",
        detail:
          "a host carries no operation; an operation is declared on the endpoint that carried it, so send that request's url and method",
      };
    }
    return operationIdentityOf(operation, identity.path);
  };

  /** One asset link of `record_observation`, reduced to its identity (goal port G1). */
  interface ResolvedAssetLink {
    readonly url: string;
    readonly relation: ObservationAssetRelation;
    readonly identity: AssetIdentity;
    /**
     * The operations it declared (surface tree ST1), in the order sent: none for a plain
     * link, and several when the worker listed the asset once per operation it carried.
     * `entry` is the index in `assets` that declared it, for a refusal to name.
     */
    readonly operations: readonly DeclaredOperation[];
    /**
     * The members its entries named (encv), each once, with the operation of the entry
     * that named it (`<protocol>:<key>`), or none.
     */
    readonly members: readonly {
      readonly member: MemberIdentity;
      readonly operation: string | undefined;
    }[];
  }

  /** One operation an asset link declared, with the `assets` entry that declared it. */
  type DeclaredOperation = OperationIdentity & { readonly entry: number };

  /** What a refused `assets[n].operation` is told after the reason. */
  const OPERATION_REFUSAL_END =
    "Nothing was recorded: fix that entry's operation or leave it out, and send the observation again";

  /**
   * Reduces `record_observation`'s `assets` to identities, or refuses the whole call (goal
   * port G1). Each entry goes through `assetIdentityOf`, the same reduction `record_asset`
   * and the importer use, so a link and a discovery of one endpoint are one asset row; a
   * method means an endpoint, none a host. An entry that cannot be read refuses with
   * `record_asset`'s own sentence, naming the entry. Duplicates — the same asset under the
   * same relation, however spelled — collapse onto the first, in the order sent.
   *
   * An entry's `operation` (surface tree ST1) is reduced with `operationIdentityOf` and
   * refused the same way. An asset listed twice with two operations is one link that
   * declared both: that is how one `POST /graphql` carries a query and a mutation in one
   * observation. A host carries no operation, and `rest` adds none — the endpoint's method
   * on its path is already its operation.
   *
   * One asset listed as a gRPC method and with an operation of another protocol is refused
   * (ST1 review 1, L1): a gRPC method is the whole endpoint. What is already recorded of an
   * asset is checked by {@link refuseContradictingOperations}, which reads the store.
   *
   * An entry whose path holds a traversal (`traversalRefusalOf`, round contexts1) is refused
   * as well, before a triage run is spent. A claim accepted before that rule settles without
   * the entry ({@link withoutPayloadAssets}).
   */
  const resolveObservationAssets = (
    entries: readonly ObservationAssetInput[],
  ): Effect.Effect<readonly ResolvedAssetLink[], MutationError> =>
    Effect.gen(function* () {
      const seen = new Map<
        string,
        {
          readonly url: string;
          readonly relation: ObservationAssetRelation;
          readonly identity: AssetIdentity;
          readonly operations: DeclaredOperation[];
          readonly members: {
            readonly member: MemberIdentity;
            readonly operation: string | undefined;
          }[];
        }
      >();
      // What each asset was declared as, under any relation: gRPC, and anything else.
      const grpc = new Map<string, string>();
      const carried = new Map<string, OperationProtocol>();
      for (const [index, entry] of entries.entries()) {
        const method = entry.method ?? null;
        const identity = assetIdentityOf({
          kind: method === null ? "host" : "endpoint",
          url: entry.url,
          method,
        });
        if (isAssetIdentityRefusal(identity)) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `assets[${String(index)}]: ${identity.detail}. Nothing was recorded: fix or drop that entry and send the observation again`,
          });
        }
        const traversal = traversalRefusalOf(entry.url);
        if (traversal !== undefined) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `assets[${String(index)}]: ${traversal.detail}. ${TRAVERSAL_CONNECTION_GUIDANCE}. Nothing was recorded: fix or drop that entry and send the observation again`,
          });
        }
        const operation = declaredOperation(entry.operation, identity);
        if (operation !== undefined && isOperationRefusal(operation)) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `assets[${String(index)}].operation: ${operation.detail}. ${OPERATION_REFUSAL_END}`,
          });
        }
        if (operation !== undefined && operation.steps.length > 0) {
          const asset = `${identity.kind} ${identity.identity}`;
          if (operation.protocol === "grpc") grpc.set(asset, operation.key);
          else carried.set(asset, operation.protocol);
          const method = grpc.get(asset);
          const other = carried.get(asset);
          if (method !== undefined && other !== undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `assets[${String(index)}].operation: this observation lists ${identity.identity} as the gRPC method ${method} and with a ${other} operation; a gRPC method is the whole endpoint and carries nothing else, so it is one or the other. ${OPERATION_REFUSAL_END}`,
            });
          }
        }
        // Its members (encv), read as bit keeps them; a host carries only what travels with
        // every request to it.
        const members: MemberIdentity[] = [];
        for (const spelling of entry.members ?? []) {
          const member = memberKeyOf(spelling);
          if (isMemberRefusal(member))
            return yield* new MutationError({
              reason: "invalid",
              detail: `assets[${String(index)}].members: ${member.detail}. Nothing was recorded: fix or drop that member and send the observation again`,
            });
          if (identity.kind === "host" && !memberHangsOnHost(member.kind))
            return yield* new MutationError({
              reason: "invalid",
              detail: `assets[${String(index)}].members: '${member.key}' is carried by one request, and this entry is a host (no method): a host carries only cookies and headers, sent or returned. Name it on the entry of the endpoint that carried or returned it, with its method. Nothing was recorded`,
            });
          members.push(member);
        }
        const key = `${entry.relation} ${identity.kind} ${identity.identity}`;
        const link = seen.get(key) ?? {
          url: entry.url,
          relation: entry.relation,
          identity,
          operations: [],
          members: [],
        };
        const carriedBy =
          operation !== undefined && operation.steps.length > 0
            ? `${operation.protocol}:${operation.key}`
            : undefined;
        for (const member of members)
          if (
            !link.members.some(
              (each) =>
                each.member.key === member.key &&
                (memberHangsOnHost(member.kind) ||
                  each.operation === carriedBy),
            )
          )
            link.members.push({ member, operation: carriedBy });
        if (
          operation !== undefined &&
          operation.steps.length > 0 &&
          !link.operations.some(
            (each) =>
              each.protocol === operation.protocol &&
              each.key === operation.key,
          )
        ) {
          link.operations.push({ ...operation, entry: index });
        }
        seen.set(key, link);
      }
      const links: readonly ResolvedAssetLink[] = [...seen.values()];
      return links;
    });

  /**
   * Refuses an observation whose declared operations contradict what is already recorded of
   * an asset it names (ST1 review 1, L1): `grpc` on an endpoint that carries operations of
   * another protocol, or another protocol on an endpoint that is a gRPC method. Naming the
   * entry, before anything is written and before a triage run is spent.
   *
   * Its own step and not part of {@link checkedObservation}, which a triaged positive runs
   * again when it settles: a settle must not fail on what another worker declared while the
   * triager ran. Such a late contradiction is recorded on the asset's own node instead
   * (`placeAsset`).
   */
  const refuseContradictingOperations = Effect.fnUntraced(function* (
    worker: AttemptCaller,
    input: RecordObservationInput,
  ) {
    const links = yield* resolveObservationAssets(input.assets ?? []);
    for (const link of links) {
      if (link.operations.length === 0) continue;
      const stored = yield* findAssetByIdentity({
        targetId: worker.targetId,
        kind: link.identity.kind,
        identity: link.identity.identity,
      }).pipe(Effect.mapError(lift("assets", link.identity.identity)));
      if (Option.isNone(stored)) continue;
      for (const operation of link.operations) {
        const conflict = yield* surfaceOperations.declarationConflict({
          assetId: stored.value.id,
          operation,
        });
        if (conflict !== undefined) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `assets[${String(operation.entry)}].operation: ${conflict}. ${OPERATION_REFUSAL_END}`,
          });
        }
      }
    }
  });

  /**
   * The stored observation's target and the stored asset's, for the same-target rule (goal
   * port G1; decoded since G2, G1 review N2). None when either row is missing.
   */
  const selectLinkSides = SqlSchema.findOneOption({
    Request: Schema.Struct({
      observationId: Schema.String,
      assetId: Schema.String,
    }),
    Result: Schema.Struct({
      observation_target: Schema.String,
      asset_target: Schema.String,
    }),
    execute: ({ observationId, assetId }) =>
      sql`SELECT o.target_id AS observation_target, a.target_id AS asset_target
          FROM counted_observations o, assets a
          WHERE o.id = ${observationId} AND a.id = ${assetId}`,
  });

  /** "tested", "used", or "tested and used": what a link-made discovery note says. */
  const discoveryVerbs = (
    relations: ReadonlySet<ObservationAssetRelation> | undefined,
  ): string =>
    relations?.has("tested") === true && relations.has("used")
      ? "tested and used"
      : relations?.has("tested") === true
        ? "tested"
        : "used";

  /**
   * Writes one observation's asset links, in its transaction (goal port G1).
   *
   * Each distinct asset is merged on identity as `recordAsset` merges it. One this call
   * records — testing it is finding it — gets a discovery row for this attempt (the URL as
   * first sent kept verbatim), an `asset.recorded` event and an `asset.enrich` request, as a
   * `record_asset` would have. Then each link is checked against the **same-target** rule —
   * the stored observation's target against the stored asset's, like `intent_anchors`'
   * same-goal rule — and written. A refusal fails the transaction, so nothing of the
   * observation is kept.
   */
  const linkObservationAssets = (
    worker: AttemptCaller,
    input: {
      readonly observationId: string;
      readonly operationId: string;
      readonly links: readonly ResolvedAssetLink[];
      readonly recordedAt: number;
    },
  ) =>
    Effect.gen(function* () {
      if (input.links.length === 0)
        return {
          linked: [] as LinkedAssetResult[],
          treeChanges: [] as readonly TreeChange[],
          members: [] as readonly {
            readonly key: string;
            readonly nodeId: string;
          }[],
        };
      const assets = new Map<
        string,
        { readonly assetId: string; readonly created: boolean }
      >();
      // Every relation each asset is linked under in this call, for its discovery note (G1
      // review N1): an asset tested and used in one call says both.
      const relationsOf = new Map<string, Set<ObservationAssetRelation>>();
      for (const link of input.links) {
        const key = `${link.identity.kind} ${link.identity.identity}`;
        const relations = relationsOf.get(key) ?? new Set();
        relations.add(link.relation);
        relationsOf.set(key, relations);
      }
      for (const link of input.links) {
        const key = `${link.identity.kind} ${link.identity.identity}`;
        if (assets.has(key)) continue;
        const { identity } = link;
        const inserted = yield* sql<{
          readonly id: string;
        }>`INSERT INTO assets (
            id, target_id, kind, identity, host, port, scheme, method, path,
            first_seen_at
          ) VALUES (
            ${identifier.newAssetId()}, ${worker.targetId}, ${identity.kind},
            ${identity.identity}, ${identity.host}, ${identity.port},
            ${identity.scheme}, ${identity.method}, ${identity.path},
            ${input.recordedAt}
          )
          ON CONFLICT(target_id, kind, identity) DO NOTHING
          RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
        const createdId = inserted[0]?.id;
        let assetId = createdId;
        if (assetId === undefined) {
          const stored = yield* findAssetByIdentity({
            targetId: worker.targetId,
            kind: identity.kind,
            identity: identity.identity,
          }).pipe(Effect.mapError(lift("assets", identity.identity)));
          if (Option.isNone(stored)) {
            return yield* new DatabaseError({
              operation: "transaction",
              reason: `asset ${identity.identity} was neither inserted nor found`,
              cause: identity,
            });
          }
          assetId = stored.value.id;
        }
        assets.set(key, { assetId, created: createdId !== undefined });
        if (createdId === undefined) continue;
        yield* sql`INSERT INTO asset_discoveries (
            asset_id, operation_id, caller_scope, intent_id, attempt_id,
            discovered_as, note, discovered_at
          ) VALUES (
            ${assetId}, ${input.operationId}, ${worker.callerScope},
            ${worker.intentId}, ${worker.attemptId}, ${link.url},
            ${`recorded with observation ${input.observationId}, which ${discoveryVerbs(relationsOf.get(key))} it`},
            ${input.recordedAt}
          )`.pipe(Effect.mapError(asDatabaseError("transaction")));
        const event = yield* appendEvent({
          kind: "asset.recorded",
          targetId: worker.targetId,
          callerScope: worker.callerScope,
          intentId: worker.intentId,
          attemptId: worker.attemptId,
          operation: "record_observation",
          operationId: input.operationId,
          subjectId: assetId,
          payload: {
            assetId,
            kind: identity.kind,
            identity: identity.identity,
            created: true,
            discoveredAs: link.url,
            observationId: input.observationId,
          },
          recordedAt: input.recordedAt,
        });
        yield* enqueueRequest({
          requestType: "asset.enrich",
          targetId: worker.targetId,
          payload: {
            assetId,
            kind: identity.kind,
            identity: identity.identity,
            host: identity.host,
            port: identity.port,
          },
          causedByEventId: event.eventId,
          enqueuedAt: input.recordedAt,
        });
      }

      const scope = yield* readScope(worker.targetId);
      const linked: LinkedAssetResult[] = [];
      for (const [position, link] of input.links.entries()) {
        const asset = assets.get(
          `${link.identity.kind} ${link.identity.identity}`,
        );
        if (asset === undefined) continue;
        const found = yield* selectLinkSides({
          observationId: input.observationId,
          assetId: asset.assetId,
        }).pipe(
          Effect.mapError(lift("observation_assets", input.observationId)),
        );
        const side = Option.getOrUndefined(found);
        if (
          side === undefined ||
          side.observation_target !== side.asset_target
        ) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `asset ${asset.assetId} (${link.identity.identity}) belongs to target '${side?.asset_target ?? "unknown"}' and this observation to target '${side?.observation_target ?? worker.targetId}'; an observation links only assets of its own target. Nothing was recorded`,
          });
        }
        yield* sql`INSERT INTO observation_assets (
            observation_id, asset_id, relation, created_at, position
          ) VALUES (
            ${input.observationId}, ${asset.assetId}, ${link.relation},
            ${input.recordedAt}, ${position}
          )`.pipe(Effect.mapError(asDatabaseError("transaction")));
        linked.push({
          assetId: asset.assetId,
          kind: link.identity.kind,
          identity: link.identity.identity,
          relation: link.relation,
          created: asset.created,
          scopeState: scopeStateOf({
            entries: scope.entries,
            hostLabel: scope.hostLabels.get(link.identity.host),
            assetLabel: scope.assetLabels.get(asset.assetId),
            subject: { host: link.identity.host },
          }).state,
        });
      }
      // The nodes it is recorded on (surface tree ST1): each link's declared operations, or
      // the node its asset hangs on. In this transaction, like the links above.
      const { treeChanges, members } =
        yield* surfaceOperations.linkObservationNodes({
          targetId: worker.targetId,
          observationId: input.observationId,
          links: input.links.flatMap((link) => {
            const asset = assets.get(
              `${link.identity.kind} ${link.identity.identity}`,
            );
            return asset === undefined
              ? []
              : [
                  {
                    assetId: asset.assetId,
                    identity: link.identity,
                    relation: link.relation,
                    operations: link.operations,
                    members: link.members,
                  },
                ];
          }),
          at: input.recordedAt,
        });
      return { linked, treeChanges, members };
    });

  /**
   * Records one asset under the authenticated caller's identity, merging on domain
   * identity and keeping every discovery.
   *
   * This is the third of §6's three identities, and the only place in this store where
   * all three are visibly distinct in one call. **Caller authority** decides which target
   * the asset lands in and is read from the credential, never from the payload — a worker
   * cannot record an asset against another engagement by asking. **Operation identity**
   * is `operationId`, namespaced to the caller's scope, and an exact retry replays with
   * `replayed: true` having written nothing. **Domain identity** is the canonical form
   * from `assetIdentityOf`: a second, genuinely different operation that finds the same
   * canonical asset does *not* create a second asset and does *not* overwrite the first
   * discovery — it adds a discovery row. One asset, two provenance records, which is
   * exactly what §6 requires of a merge.
   *
   * The merge is `ON CONFLICT DO NOTHING` followed by a read, rather than a read followed
   * by a conditional insert: inside one transaction both are correct, and letting the
   * unique index decide means the schema is what enforces identity rather than this
   * function's control flow.
   *
   * `created` and `replayed` are separate booleans because they answer different
   * questions. `replayed` means this command had already been accepted. `created: false`
   * with `replayed: false` means a new command found a known asset — new knowledge about
   * where it was seen, no new asset.
   */
  /* ── Target scope: the entries, the labels, and the one effective read ─────────── */

  const ScopeEntryRow = Schema.Struct({
    id: Schema.String,
    target_id: Schema.String,
    effect: ScopeEffect,
    kind: ScopeKind,
    value: Schema.String,
    source: ScopeEntrySource,
    note: Schema.NullOr(Schema.String),
    created_at: Schema.Finite,
  });
  const scopeEntryColumns = Object.keys(ScopeEntryRow.fields).join(", ");

  const selectScopeEntries = SqlSchema.findAll({
    Request: Schema.String,
    Result: ScopeEntryRow,
    execute: (targetId) =>
      sql.unsafe(
        `SELECT ${scopeEntryColumns} FROM scope_entries WHERE target_id = ?
         ORDER BY effect, kind, value`,
        [targetId],
      ),
  });

  /**
   * One entry under the opposite effect with the same kind and value, if there is one.
   *
   * This is what makes D2's contradiction refusal possible. The unique index is per
   * effect, so the database would happily hold `in`/`host`/`blog.acme.com` beside
   * `out`/`host`/`blog.acme.com`; this read is how the write path notices.
   */
  const findOpposingScopeEntry = SqlSchema.findOneOption({
    Request: Schema.Struct({
      targetId: Schema.String,
      effect: Schema.String,
      kind: Schema.String,
      value: Schema.String,
    }),
    Result: Schema.Struct({ id: Schema.String, effect: Schema.String }),
    execute: (request) =>
      sql`SELECT id, effect FROM scope_entries
          WHERE target_id = ${request.targetId}
            AND kind = ${request.kind}
            AND value = ${request.value}
            AND effect = ${request.effect}`,
  });

  const findScopeEntryById = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, entryId: Schema.String }),
    Result: ScopeEntryRow,
    execute: (request) =>
      sql.unsafe(
        `SELECT ${scopeEntryColumns} FROM scope_entries
         WHERE target_id = ? AND id = ?`,
        [request.targetId, request.entryId],
      ),
  });

  const HostLabelRow = Schema.Struct({
    target_id: Schema.String,
    host: Schema.String,
    state: ScopeLabelState,
    reason: Schema.NullOr(Schema.String),
    set_by: Schema.String,
    set_at: Schema.Finite,
  });
  const hostLabelColumns = Object.keys(HostLabelRow.fields).join(", ");

  const selectHostLabels = SqlSchema.findAll({
    Request: Schema.String,
    Result: HostLabelRow,
    execute: (targetId) =>
      sql.unsafe(
        `SELECT ${hostLabelColumns} FROM host_scope_labels WHERE target_id = ?
         ORDER BY host`,
        [targetId],
      ),
  });

  const AssetLabelRow = Schema.Struct({
    asset_id: Schema.String,
    state: ScopeLabelState,
    reason: Schema.NullOr(Schema.String),
    set_by: Schema.String,
    set_at: Schema.Finite,
  });
  const assetLabelColumns = Object.keys(AssetLabelRow.fields).join(", ");

  /**
   * Every asset label in this file, joined to `assets` only to bound it to one target.
   *
   * `asset_scope_labels` has no `target_id` of its own — its key references `assets(id)`,
   * which has one — so the target filter goes through the join rather than being a column
   * that could disagree with the asset's.
   */
  /**
   * Every asset label in this file, with the identity and host of the asset it is on.
   *
   * The join is already needed to bound the read to one target — `asset_scope_labels` has
   * no `target_id` of its own, by design, because its key references `assets(id)` which
   * has one — so the asset's `identity` and `host` come back for free. The prompt block
   * names a labelled asset by its identity, and a host-keyed lookup needs its host, so
   * carrying both here is cheaper than a second read and cannot disagree with the row.
   */
  const selectAssetLabels = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      ...AssetLabelRow.fields,
      identity: Schema.String,
      host: Schema.String,
    }),
    execute: (targetId) =>
      sql.unsafe(
        `SELECT ${assetLabelColumns
          .split(", ")
          .map((column) => `asset_scope_labels.${column}`)
          .join(", ")},
           assets.identity AS identity,
           assets.host AS host
         FROM asset_scope_labels
         INNER JOIN assets ON assets.id = asset_scope_labels.asset_id
         WHERE assets.target_id = ?
         ORDER BY asset_scope_labels.asset_id`,
        [targetId],
      ),
  });

  /** The asset a label is about, so a write can refuse one for another target's row. */
  const findAssetForLabel = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      target_id: Schema.String,
      host: Schema.String,
      identity: Schema.String,
    }),
    execute: (assetId) =>
      sql`SELECT id, target_id, host, identity FROM assets WHERE id = ${assetId}`,
  });

  /** One stored entry row as the contract's {@link ScopeEntry}. */
  const scopeEntryOf = (row: typeof ScopeEntryRow.Type): ScopeEntry => ({
    entryId: row.id,
    targetId: row.target_id,
    effect: row.effect,
    kind: row.kind,
    value: row.value,
    source: row.source,
    note: row.note,
    createdAt: row.created_at,
  });

  const hostLabelOf = (row: typeof HostLabelRow.Type): HostScopeLabel => ({
    targetId: row.target_id,
    host: row.host,
    state: row.state,
    reason: row.reason,
    setBy: row.set_by,
    setAt: row.set_at,
  });

  const assetLabelOf = (row: typeof AssetLabelRow.Type): AssetScopeLabel => ({
    assetId: row.asset_id,
    state: row.state,
    reason: row.reason,
    setBy: row.set_by,
    setAt: row.set_at,
  });

  /**
   * Everything the derivation needs for one target, in three statements.
   *
   * The unit of reading, because `scopeStateOf` takes the entries and the two labels
   * already looked up. A caller that wanted to decide one subject and read the entries
   * itself would be the second code path that can disagree about whether a host is in
   * scope, which is an anti-goal this design names outright.
   */
  const readScope = Effect.fnUntraced(function* (targetId: string) {
    const entries = yield* selectScopeEntries(targetId).pipe(
      Effect.mapError(lift("scope_entries", targetId)),
    );
    const hosts = yield* selectHostLabels(targetId).pipe(
      Effect.mapError(lift("host_scope_labels", targetId)),
    );
    const assets = yield* selectAssetLabels(targetId).pipe(
      Effect.mapError(lift("asset_scope_labels", targetId)),
    );
    return {
      entries: entries.map(scopeEntryOf),
      hostLabels: new Map(hosts.map((row) => [row.host, hostLabelOf(row)])),
      assetLabels: new Map(
        assets.map((row) => [row.asset_id, assetLabelOf(row)]),
      ),
      /**
       * The labelled assets with the identity the prompt block names them by.
       *
       * Kept beside the map rather than folded into it: the ladder looks a label up by
       * asset id and does not care what the asset is called, while the block has to print
       * `GET https://app.acme.test:443/internal/metrics` for a reader to act on. One read
       * answers both.
       */
      labelledAssets: assets.map((row) => ({
        label: assetLabelOf(row),
        identity: row.identity,
        host: row.host,
      })),
    };
  });

  const recordAsset = Effect.fn("ObservationStore.recordAsset")(function* (
    caller: CallerContext,
    input: RecordAssetInput,
  ) {
    const worker = yield* attemptCallerOrFail(caller, "record an asset");
    const recordedAt = yield* Clock.currentTimeMillis;
    const key = `${worker.callerScope}:record_asset:${input.operationId}`;
    const requestHash = hashRequest(worker, input);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          // Receipt before authority, for the reason recorded on `recordObservation`: a
          // replay writes nothing and creates no external effect, and refusing it would
          // make a transport retry across a settlement boundary look like lost work.
          if (Option.isSome(existing)) {
            const receipt = existing.value;
            if (receipt.request_hash !== requestHash) {
              return yield* new MutationError({
                reason: "conflict",
                detail: `operation ${input.operationId} was already used with different input`,
              });
            }
            const original = yield* replayResult(
              key,
              RecordAssetResult,
              receipt.result,
            );
            return { ...original, replayed: true };
          }

          yield* checkAttemptAuthority(worker);

          const identity = assetIdentityOf(input);
          if (isAssetIdentityRefusal(identity)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: identity.detail,
            });
          }
          const traversal = traversalRefusalOf(input.url);
          if (traversal !== undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `${traversal.detail}. ${TRAVERSAL_CONNECTION_GUIDANCE}`,
            });
          }
          if (yield* uncoveredLoopback(worker.targetId, input))
            return yield* new MutationError({
              reason: "invalid",
              detail: loopbackRefusalOf(input.url),
            });
          // The operation it carries (surface tree ST1), reduced before anything is written.
          const operation = declaredOperation(input.operation, identity);
          if (operation !== undefined && isOperationRefusal(operation)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `operation: ${operation.detail}`,
            });
          }

          /*
           * `created` is read off the insert, not off a timestamp.
           *
           * `ON CONFLICT DO NOTHING RETURNING id` yields one row when this statement wrote
           * the asset and none when the unique index already held it, which is exactly
           * what `created` reports. The earlier form compared the stored `first_seen_at`
           * to this call's own clock reading, which holds only while no two writes share a
           * millisecond — so a second discovery landing in the same millisecond as the
           * first reported `created: true` and claimed a known asset was new.
           *
           * It was not theoretical: `store.test.ts`'s endpoint-merge case failed
           * intermittently on a fast machine, and `importAsset` — which records every host
           * off one page in one loop — would have had the collision as its normal case.
           */
          const inserted = yield* sql<{
            readonly id: string;
          }>`INSERT INTO assets (
              id, target_id, kind, identity, host, port, scheme, method, path,
              first_seen_at
            ) VALUES (
              ${identifier.newAssetId()}, ${worker.targetId}, ${identity.kind},
              ${identity.identity}, ${identity.host}, ${identity.port},
              ${identity.scheme}, ${identity.method}, ${identity.path},
              ${recordedAt}
            )
            ON CONFLICT(target_id, kind, identity) DO NOTHING
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
          const created = inserted.length > 0;
          const stored = yield* findAssetByIdentity({
            targetId: worker.targetId,
            kind: identity.kind,
            identity: identity.identity,
          }).pipe(Effect.mapError(lift("assets", identity.identity)));
          if (Option.isNone(stored)) {
            // Unreachable: the insert either wrote the row or found it already there,
            // inside this transaction. Reported rather than asserted away, because an
            // `ON CONFLICT DO NOTHING` whose row then cannot be read would mean the
            // unique index and this query disagree about identity.
            return yield* new DatabaseError({
              operation: "transaction",
              reason: `asset ${identity.identity} was neither inserted nor found`,
              cause: identity,
            });
          }
          const asset = stored.value;

          yield* sql`INSERT INTO asset_discoveries (
              asset_id, operation_id, caller_scope, intent_id, attempt_id,
              discovered_as, note, discovered_at
            ) VALUES (
              ${asset.id}, ${input.operationId}, ${worker.callerScope},
              ${worker.intentId}, ${worker.attemptId}, ${input.url},
              ${input.note}, ${recordedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          const discoveries = yield* countDiscoveries(asset.id).pipe(
            Effect.mapError(lift("asset_discoveries", asset.id)),
          );

          // A declaration that contradicts where the asset hangs (ST1 review 1, L1) is
          // refused here, and the failure rolls back the rows above: nothing is recorded.
          const conflict =
            operation === undefined
              ? undefined
              : yield* surfaceOperations.declarationConflict({
                  assetId: asset.id,
                  operation,
                });
          if (conflict !== undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `operation: ${conflict}. Nothing was recorded`,
            });
          }

          // Its place in the surface tree (surface tree ST1), in this transaction: the
          // asset's node, and the nodes of the operation it declared. Both are named in
          // the result and the event by their paths (ST1 review 1, N5).
          const placed = yield* surfaceOperations.placeAsset({
            targetId: worker.targetId,
            assetId: asset.id,
            identity,
            operation,
            at: recordedAt,
          });
          const node = yield* surfaceOperations.nodePath(placed.nodeId);
          const operationNode =
            placed.recordedOn === placed.nodeId
              ? undefined
              : yield* surfaceOperations.nodePath(placed.recordedOn);

          /*
           * The asset's scope state, reported on the write.
           *
           * D9: a worker that records an out-of-scope host is told so immediately rather
           * than finding out never. It is **not** a gate — the rows above are already
           * written and this transaction is not going to refuse them — and the sentence
           * says so, because `out` on a target with nothing authored means "nothing
           * covers this yet" rather than "you were denied".
           *
           * Read inside the same transaction as the write, so the state reported is the
           * state as of the moment the asset landed rather than a slightly later one.
           */
          const scope = yield* readScope(worker.targetId);
          const scopeState = scopeStateOf({
            entries: scope.entries,
            hostLabel: scope.hostLabels.get(identity.host),
            assetLabel: scope.assetLabels.get(asset.id),
            subject: { host: identity.host },
          });

          const result: RecordAssetResult = {
            assetId: asset.id,
            kind: identity.kind,
            identity: identity.identity,
            created,
            replayed: false,
            discoveries: discoveries.value,
            scopeState: scopeState.state,
            scopeDetail: describeScopeState(scopeState),
            node,
            ...(operationNode === undefined ? {} : { operationNode }),
          };

          yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${worker.callerScope}, 'record_asset', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${recordedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          const event = yield* appendEvent({
            kind: "asset.recorded",
            targetId: worker.targetId,
            callerScope: worker.callerScope,
            intentId: worker.intentId,
            attemptId: worker.attemptId,
            operation: "record_asset",
            operationId: input.operationId,
            subjectId: asset.id,
            payload: {
              assetId: asset.id,
              kind: identity.kind,
              identity: identity.identity,
              created,
              discoveredAs: input.url,
              // Where it hangs in the surface tree, and the operation this call declared
              // on it — as bit keeps the key, with the node it is (ST1 review 1, N5).
              node,
              ...(operation === undefined || operation.steps.length === 0
                ? {}
                : {
                    operation: {
                      protocol: operation.protocol,
                      key: operation.key,
                      node: operationNode ?? node,
                    },
                  }),
            },
            recordedAt,
          });
          yield* enqueueRequest({
            requestType: "asset.enrich",
            targetId: worker.targetId,
            payload: {
              assetId: asset.id,
              kind: identity.kind,
              identity: identity.identity,
              host: identity.host,
              port: identity.port,
            },
            causedByEventId: event.eventId,
            enqueuedAt: recordedAt,
          });

          // Beside the result, never in the receipt (ST3b-2 review 1, M1).
          return placed.treeChanges.length === 0
            ? result
            : { ...result, treeChanges: placed.treeChanges };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const countImports = SqlSchema.findOne({
    Request: Schema.String,
    Result: CountRow,
    execute: (assetId) =>
      sql`SELECT COUNT(*) AS value FROM asset_imports
          WHERE asset_id = ${assetId}`,
  });

  /**
   * Records one asset the scope importer read off a program page (D14).
   *
   * {@link recordAsset}'s sibling, and the differences are the decision rather than
   * convenience.
   *
   * **The caller is the operator's authority, not an attempt's.** A {@link HostContext},
   * the same thing `addScopeEntry` and `setHostScopeLabel` take, so there is no credential
   * path that reaches here at all — which is what makes this write available to the
   * importer in the first place. `recordAsset` opens with `attemptCallerOrFail` and this
   * deliberately does not: there is no attempt to authenticate, because the importer
   * finishes before any goal, intent or attempt exists. The target comes from the caller
   * and never from the payload, exactly as it does for a worker.
   *
   * **The provenance row goes in `asset_imports`, and `asset_discoveries` is untouched.**
   * Its `intent_id` and `attempt_id` stay `NOT NULL`: see `0023`'s commentary for why the
   * invariant is worth a second table, and `0010`'s for what the invariant buys.
   *
   * **The `assets` row is the same row a worker would have written.** Same
   * `assetIdentityOf`, same unique index, same `ON CONFLICT DO NOTHING` letting the index
   * decide identity rather than this function's control flow. So a host this imports and
   * the same host a worker later discovers are one asset with one row in each provenance
   * table, in either order — and `created: false` with `imports: 1` is what "the worker
   * got here first" looks like from this side.
   *
   * **Retry semantics are `recordAsset`'s**, keyed on `operationId` under the operator's
   * scope: an exact retry replays the stored result having written nothing, and the same
   * id with different input is a `conflict`. The primary key on `(asset_id, operation_id)`
   * is the schema half of the same claim.
   *
   * **It enqueues no `asset.enrich` request, and that is a decision.** `recordAsset` does,
   * because a worker's discovery happens inside a live hunt. An import happens at target
   * creation, and D13's control rests on one property: creating a target starts no work,
   * so the operator's review of the imported scope sits in a real gap before the first
   * execution. Enrichment is "resolving a name, fingerprinting a service"
   * (`contracts/event.ts`) — traffic to the client's estate. Queuing it here would put
   * work against a scraped host *before* the person reviewing the scrape saw it, which is
   * the one thing that property exists to prevent. The asset can be enriched when a hunt
   * reaches it.
   */
  const importAsset = Effect.fn("ObservationStore.importAsset")(function* (
    caller: HostContext,
    input: ImportAssetInput,
  ) {
    const importedAt = yield* Clock.currentTimeMillis;
    const key = `${caller.callerScope}:import_asset:${input.operationId}`;
    const requestHash = hashRequest(caller, input);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          if (Option.isSome(existing)) {
            const receipt = existing.value;
            if (receipt.request_hash !== requestHash) {
              return yield* new MutationError({
                reason: "conflict",
                detail: `operation ${input.operationId} was already used with different input`,
              });
            }
            const original = yield* replayResult(
              key,
              ImportAssetResult,
              receipt.result,
            );
            return { ...original, replayed: true };
          }

          const identity = assetIdentityOf(input);
          if (isAssetIdentityRefusal(identity)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: identity.detail,
            });
          }
          const traversal = traversalRefusalOf(input.url);
          if (traversal !== undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail: traversal.detail,
            });
          }

          /*
           * The merge, and **`created` read off the insert rather than off a timestamp.**
           *
           * `ON CONFLICT DO NOTHING RETURNING id` yields one row when this statement wrote
           * the asset and no rows when the unique index already held it, which is the
           * exact fact `created` is supposed to report. `recordAsset` derives the same
           * boolean by comparing the stored `first_seen_at` to its own clock reading, and
           * that is true only as long as no two writes share a millisecond. An importer is
           * precisely the caller that breaks it: it records every host off one page in one
           * loop, so same-millisecond writes are the normal case rather than a race, and a
           * second import of a host already imported would report `created: true`.
           *
           * (That derivation is `recordAsset`'s and is left alone here — it is outside this
           * slice — but it is a real latent bug there, and `store.test.ts`'s endpoint-merge
           * test fails intermittently on a fast machine because of it.)
           */
          const inserted = yield* sql<{
            readonly id: string;
          }>`INSERT INTO assets (
              id, target_id, kind, identity, host, port, scheme, method, path,
              first_seen_at
            ) VALUES (
              ${identifier.newAssetId()}, ${caller.targetId}, ${identity.kind},
              ${identity.identity}, ${identity.host}, ${identity.port},
              ${identity.scheme}, ${identity.method}, ${identity.path},
              ${importedAt}
            )
            ON CONFLICT(target_id, kind, identity) DO NOTHING
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
          const created = inserted.length > 0;
          const stored = created
            ? undefined
            : yield* findAssetByIdentity({
                targetId: caller.targetId,
                kind: identity.kind,
                identity: identity.identity,
              }).pipe(Effect.mapError(lift("assets", identity.identity)));
          const assetId =
            inserted[0]?.id ??
            (stored !== undefined && Option.isSome(stored)
              ? stored.value.id
              : undefined);
          if (assetId === undefined) {
            // Unreachable, for `recordAsset`'s reason: the insert either wrote the row or
            // the unique index already held it, inside this transaction. Reported rather
            // than asserted away, because an `ON CONFLICT DO NOTHING` whose row then
            // cannot be read would mean the index and this query disagree about identity.
            return yield* new DatabaseError({
              operation: "transaction",
              reason: `asset ${identity.identity} was neither inserted nor found`,
              cause: identity,
            });
          }

          yield* sql`INSERT INTO asset_imports (
              asset_id, operation_id, caller_scope, source_url, imported_as, note,
              imported_at
            ) VALUES (
              ${assetId}, ${input.operationId}, ${caller.callerScope},
              ${input.sourceUrl}, ${input.url}, ${input.note}, ${importedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          const imports = yield* countImports(assetId).pipe(
            Effect.mapError(lift("asset_imports", assetId)),
          );

          // An imported asset has its node too (surface tree ST1), in this transaction.
          yield* surfaceOperations.placeAsset({
            targetId: caller.targetId,
            assetId,
            identity,
            at: importedAt,
          });

          /*
           * The asset's scope state, from the one ladder read.
           *
           * `readScope` and `scopeStateOf`, the same pair `recordAsset` and
           * `assetsWithScope` use. D3 and D5 both forbid a second implementation of this,
           * and the importer is the caller with the most to lose from one: it is the thing
           * that just wrote the entries this is derived from, so a ladder that disagreed
           * with the Scope tab would be disagreeing with its own work.
           *
           * Read inside the transaction, so the state reported is the state as of the
           * moment the asset landed.
           */
          const scope = yield* readScope(caller.targetId);
          const scopeState = scopeStateOf({
            entries: scope.entries,
            hostLabel: scope.hostLabels.get(identity.host),
            assetLabel: scope.assetLabels.get(assetId),
            subject: { host: identity.host },
          });

          const result: ImportAssetResult = {
            assetId,
            kind: identity.kind,
            identity: identity.identity,
            created,
            replayed: false,
            imports: imports.value,
            scopeState: scopeState.state,
            scopeDetail: describeScopeState(scopeState),
          };

          yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${caller.callerScope}, 'import_asset', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${importedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          yield* appendEvent({
            kind: "asset.imported",
            targetId: caller.targetId,
            callerScope: caller.callerScope,
            /*
             * Null, and honestly so (§6, and `contracts/event.ts`'s invariant). These two
             * columns are caller authority, and this caller has none of either kind:
             * inventing an intent so a column could be filled is the conflation the
             * separation exists to prevent, and is the same move a nullable
             * `asset_discoveries.intent_id` would have made in the provenance row.
             */
            intentId: null,
            attemptId: null,
            operation: "import_asset",
            operationId: input.operationId,
            subjectId: assetId,
            payload: {
              assetId,
              kind: identity.kind,
              identity: identity.identity,
              created,
              importedAs: input.url,
              sourceUrl: input.sourceUrl,
            },
            recordedAt: importedAt,
          });

          return result;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const findGoal = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String, target_id: Schema.String }),
    execute: (goalId) =>
      sql`SELECT id, target_id FROM goals WHERE id = ${goalId}`,
  });

  /** An anchor candidate, resolved to whatever kind of node it actually is. */
  const classifyAnchor = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({
      as_observation_goal: Schema.NullOr(Schema.String),
      as_intent: Schema.NullOr(Schema.String),
      as_goal: Schema.NullOr(Schema.String),
    }),
    execute: (nodeId) =>
      sql`SELECT
            (SELECT intents.goal_id FROM counted_observations AS observations
               INNER JOIN intents ON intents.id = observations.intent_id
             WHERE observations.id = ${nodeId}) AS as_observation_goal,
            (SELECT id FROM intents WHERE id = ${nodeId}) AS as_intent,
            (SELECT id FROM goals WHERE id = ${nodeId}) AS as_goal`,
  });

  const findIntentById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (intentId) => sql`SELECT id FROM intents WHERE id = ${intentId}`,
  });

  /**
   * How many intents one caller scope has committed, from its own receipts.
   *
   * **The receipt table is the count, and it is exact rather than approximate.** A
   * receipt row is written inside the same transaction as the intent it describes, so
   * there is no window in which one exists without the other; a replayed `operation_id`
   * matches an existing receipt and writes neither, so a transport retry does not inflate
   * the number; and a refused call rolls the transaction back, so nothing is counted for an
   * intent that was not created.
   *
   * It relies on one property, stated because the count is a budget and a budget that
   * could be spent by somebody else would be a bug: **a caller scope names exactly one
   * round**. `callerScopeOf` builds it as `<targetId>/round/<roundId>` from ids minted by
   * `identifier.ts`, never from anything a model or an operator supplied, so no two rounds
   * share a scope and no other kind of caller can write an `add_intent` receipt into one —
   * the operation every creation tool records, whatever the tool is called (see below).
   * A round's fallback main agent writes under `<targetId>/round/<roundId>/fallback`, and
   * both scopes are counted whichever is asked for: the budget is the round's.
   *
   * Preferred to a `created_by_round_id` column on `intents` because that column would be
   * written and never read: the budget is the only question anybody asks of it, the
   * receipts already answer that question exactly, and a migration for a write-only column
   * is a migration that has to be maintained for no reader.
   */
  const countScopedIntents = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ added: Schema.Int }),
    execute: (callerScope) => {
      const round = callerScope.endsWith(FALLBACK_SCOPE_SUFFIX)
        ? callerScope.slice(0, -FALLBACK_SCOPE_SUFFIX.length)
        : callerScope;
      return sql`SELECT COUNT(*) AS added FROM command_receipts
          WHERE caller_scope IN (${round}, ${round + FALLBACK_SCOPE_SUFFIX})
            AND operation = 'add_intent'`;
    },
  });

  /**
   * An intent of this goal that is already out to answer one dimension.
   *
   * The duplicate join the spec's decision 10 asks for: `addresses_dimension` against the
   * goal's intents that are **not finished**. `proposed`, `open` and `claimed` are the
   * live ones — nobody has concluded them, so a second intent on the same dimension would
   * be two runs answering one question — and `answered` and `abandoned` are deliberately
   * *not* duplicates: a question whose first attempt came back, or whose direction the
   * operator dropped, is a legitimate thing to take on again.
   *
   * Oldest first, so the refusal names the intent that got there rather than whichever row
   * the planner happened to sort to.
   */
  /**
   * An open intent whose workers' refusals left it without an answer (round workerfb1): no
   * reason to refuse the planner the same question again.
   */
  const LEFT_BY_A_REFUSAL = sql.literal(`${LEFT_BY_REFUSAL_SQL} IS NOT NULL`);

  const findLiveIntentForDimension = SqlSchema.findOneOption({
    Request: Schema.Struct({
      goalId: Schema.String,
      dimensionId: Schema.String,
    }),
    Result: Schema.Struct({
      id: Schema.String,
      question: Schema.String,
      status: IntentStatus,
    }),
    execute: (request) =>
      sql`SELECT id, question, status FROM intents
          WHERE goal_id = ${request.goalId}
            AND addresses_dimension = ${request.dimensionId}
            AND status IN ('proposed', 'open', 'claimed')
            AND NOT ${LEFT_BY_A_REFUSAL}
          ORDER BY created_at, id
          LIMIT 1`,
  });

  /**
   * The round-scoped checks a round's creation tools make that the host's own path does not.
   *
   * Two hooks rather than one, because the two groups of checks can only be made at
   * different points in the write below and putting them in one place would mean doing a
   * read twice or refusing in the wrong order:
   *
   * - `beforeValidation` runs immediately after the receipt branch and before anything
   *   about the payload is checked. The round's authority, its goal's status and its budget
   *   are facts about the *caller*, and a planner whose budget is spent should be told to
   *   record its disposition rather than told that the anchor it sent was also wrong.
   * - `afterDimension` runs once the declared dimension has been resolved to a row,
   *   because the duplicate join is on the resolved id and resolving it a second time here
   *   would be a second read with a second chance to disagree.
   *
   * Both are `undefined` on the host's path, which is what makes this a widening of
   * `addIntent` rather than a second implementation of it: there is one copy of the
   * anchoring rule, the receipt semantics and the event.
   */
  interface RoundIntentChecks<E> {
    readonly beforeValidation: Effect.Effect<void, E>;
    readonly afterDimension: (
      addressesDimensionId: string | null,
    ) => Effect.Effect<void, E>;
  }

  /**
   * Creates one intent, with §4's anchoring rule enforced here rather than in a tool.
   *
   * §4 calls this the differentiator and says to implement it before anything else that
   * writes to the graph: **an intent anchors only to existing recorded evidence, never to
   * an intent, a goal or a hint, and an empty parent list means a new top-level
   * direction.** The rejection is instructive, not a bare failure — a planner that is
   * told "that is an intent, and an intent cannot anchor an intent; leave the list empty
   * for a new direction" can correct itself, where one told "invalid parent" cannot.
   *
   * **Why it is in the store and not a planner tool.** Intents are planner-generated and
   * a planner round has no execution attempt, so there is no `CallerContext` to
   * authenticate: `checkAuthority` validates against a live unsettled attempt and would
   * refuse every planner. The host creates intents, as it does today, and the
   * planner-facing surface waits for Sprint 07 when there is a loop to authenticate. What
   * this buys is that the rule cannot be bypassed by writing an intent some other way —
   * there is no other way.
   *
   * The caller's authority is still not the payload's. `host.targetId` comes from the
   * process that owns the registry, and the goal's own `target_id` is checked against it:
   * a goal from another target cannot be given an intent from here.
   *
   * Four refusals, none of which writes anything: no such goal, a goal from another
   * target, an anchor that is not recorded evidence (named by what it actually is), and an
   * anchor from a different goal. A duplicate anchor in one call is refused rather than
   * collapsed, like a duplicate dimension address, because the primary key would swallow
   * it silently and a caller that sent one twice has made a mistake worth hearing about.
   */
  const addIntentWithin = <E = never>(
    host: HostContext,
    input: AddIntentInput,
    createdAt: number,
    /**
     * Generic in its error, so the host's path does not inherit a failure it cannot
     * produce. With `checks: undefined`, `E` is inferred `never` and `addIntent`'s error
     * channel is exactly what it was before this slice — which is the property that makes
     * widening this function a safe thing to have done.
     */
    checks: RoundIntentChecks<E> | undefined,
  ) => {
    /*
     * The receipt's operation is still spelled `add_intent`, the name the planner's tool
     * had before intent kinds (findings loop F5): stored rows carry it, every round's
     * budget is a count of receipts with it, and all three creation tools
     * (`create_exploration_intent`, `create_finding_intent`, `create_fact_check_intent`)
     * write it — so one round's budget counts every kind, and an operation id is one
     * intent whichever tool it was sent to. It names a stored operation, not a tool.
     */
    const key = `${host.callerScope}:add_intent:${input.operationId}`;
    const requestHash = hashRequest(
      { callerScope: host.callerScope, targetId: host.targetId },
      input,
    );
    return Effect.gen(function* () {
      const existing = yield* findReceipt(key).pipe(
        Effect.mapError(lift("command_receipts", key)),
      );
      if (Option.isSome(existing)) {
        const receipt = existing.value;
        if (receipt.request_hash !== requestHash) {
          return yield* new MutationError({
            reason: "conflict",
            detail: `operation ${input.operationId} was already used with different input`,
          });
        }
        const original = yield* replayResult(
          key,
          AddIntentResult,
          receipt.result,
        );
        return { ...original, replayed: true };
      }

      /**
       * The round's own checks, **after** the receipt and before anything else.
       *
       * After the receipt for the reason `recordObservation`'s order gives: a replay
       * writes nothing and hands back what this store already committed, and refusing
       * it would make a transport retry look like a refused write. It matters more here
       * than it reads — a round that adds its fifth intent and loses the response would
       * otherwise be told `budget_spent` for a write that *succeeded*, and would
       * conclude it had added four.
       *
       * Before the payload for the reason on {@link RoundIntentChecks}: a spent budget
       * and an ended goal are facts about the caller, and the correction for both is to
       * stop rather than to send a better anchor.
       */
      if (checks !== undefined) yield* checks.beforeValidation;

      const goal = yield* findGoal(input.goalId).pipe(
        Effect.mapError(lift("goals", input.goalId)),
      );
      if (Option.isNone(goal)) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `no goal ${input.goalId} exists; an intent is always a direction under a goal`,
        });
      }
      if (goal.value.target_id !== host.targetId) {
        return yield* new MutationError({
          reason: "unauthorized",
          detail: `goal ${input.goalId} belongs to target ${goal.value.target_id}, not ${host.targetId}`,
        });
      }
      const clash = yield* findIntentById(input.intentId).pipe(
        Effect.mapError(lift("intents", input.intentId)),
      );
      if (Option.isSome(clash)) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `intent ${input.intentId} already exists; an intent id is never reused, and a retry of this command needs the operation id, not the intent id`,
        });
      }

      const seen = new Set<string>();
      for (const anchorId of input.anchorObservationIds) {
        if (seen.has(anchorId)) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `anchor '${anchorId}' is listed twice in anchorObservationIds`,
          });
        }
        seen.add(anchorId);
        const kinds = yield* classifyAnchor(anchorId).pipe(
          Effect.mapError(lift("observations", anchorId)),
        );
        if (kinds.as_observation_goal === null) {
          // The instructive refusal §4 asks for: it names what the id *is*, says why
          // that kind cannot anchor, and gives the way to express a new direction.
          const what =
            kinds.as_intent !== null
              ? "an intent"
              : kinds.as_goal !== null
                ? "a goal"
                : "nothing recorded in this target";
          return yield* new MutationError({
            reason: "invalid",
            detail: `anchor '${anchorId}' is ${what} and cannot anchor an intent. Only a recorded observation may anchor one, never an intent, a goal or a hint, because an intent anchored to another intent is speculation about speculation. Leave anchorObservationIds empty for a new top-level direction.`,
          });
        }
        // Its own goal's, or a goal it reads (surface tree ST4): a linked goal's
        // observations are the reader's at the same level as its own, and anchoring an
        // intent of the reader on one writes nothing of the other goal's.
        const readable =
          kinds.as_observation_goal === input.goalId ||
          (yield* goalReadsOperations.readableGoals(input.goalId)).includes(
            kinds.as_observation_goal ?? "",
          );
        if (!readable) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `anchor '${anchorId}' is an observation under goal ${kinds.as_observation_goal}, and this intent is under goal ${input.goalId}; an intent anchors to evidence from its own goal or a goal it reads`,
          });
        }
      }

      let addressesDimensionId: string | null = null;
      if (input.addressesDimension !== null) {
        const parsed = parseDimensionAddress(input.addressesDimension);
        if (parsed === undefined) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `'${input.addressesDimension}' is not an untested-dimension address; use the exact address from the briefing, e.g. obs_000003_attempt-x#u1, or send no address at all for a direction that answers no recorded question`,
          });
        }
        const dimension = yield* findDimensionByPosition({
          observationId: parsed.observationId,
          position: parsed.index,
        }).pipe(
          Effect.mapError(
            lift("observation_dimensions", input.addressesDimension),
          ),
        );
        if (Option.isNone(dimension)) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `no untested dimension is recorded at '${input.addressesDimension}'`,
          });
        }
        if (dimension.value.source_goal_id !== input.goalId) {
          return yield* new MutationError({
            reason: "invalid",
            detail: `dimension '${input.addressesDimension}' was raised under goal ${dimension.value.source_goal_id}, and this intent is under goal ${input.goalId}`,
          });
        }
        addressesDimensionId = dimension.value.dimension_id;
      }

      // The duplicate join, on the id the alias just resolved to rather than on the
      // alias: two briefings can print one dimension under two addresses only if the
      // row moves, and the row is what the join has to agree with. Host callers skip
      // it — an operator adding a second intent on one dimension is making a choice,
      // and a planner doing it is losing track of what it has already proposed.
      if (checks !== undefined)
        yield* checks.afterDimension(addressesDimensionId);

      // Advisory, and stored as given: nothing reads these as what ran. An empty
      // option list becomes null for the reason `canonicalModelOptions` says — it
      // would claim an opinion — and the rest is sorted so the same suggestion is the
      // same bytes.
      const suggestedOptions = canonicalModelOptions(
        input.suggestedModelOptions ?? null,
      );
      // Its kind, fixed here and never changed (findings loop F5); an exploration intent
      // when none was given, as every intent was before kinds.
      const kind: IntentKind = input.kind ?? "exploration";
      const statement =
        kind === "fact_check" ? (input.statement ?? "").trim() : "";
      // The operator fact a fact check tests (surface tree ST4), checked by `checkIntentKind`.
      const factId =
        kind === "fact_check" ? (input.factId ?? "").trim() || null : null;
      // The host's path has no kind check of its own: a fact id that is not an approved
      // fact here is refused, not left to the foreign key (a round's add never gets here
      // with one: `checkIntentKind` refused it first).
      if (
        factId !== null &&
        !(yield* factOperations.isApprovedFact(host.targetId, factId))
      )
        return yield* new MutationError({
          reason: "invalid",
          detail: `fact_id '${factId}' is not an approved fact of this target; nothing was created`,
        });
      yield* sql`INSERT INTO intents (
              id, goal_id, target_id, question, created_at, addresses_dimension,
              status, suggested_instance_id, suggested_model, suggested_model_options,
              kind, statement, fact_id
            ) VALUES (
              ${input.intentId}, ${input.goalId}, ${host.targetId},
              ${input.question}, ${createdAt}, ${addressesDimensionId},
              'open', ${input.suggestedInstanceId ?? null},
              ${input.suggestedModel ?? null},
              ${suggestedOptions === null ? null : JSON.stringify(suggestedOptions)},
              ${kind}, ${statement === "" ? null : statement}, ${factId}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));
      // What a finding intent declares before any worker runs: its markers, in order, and
      // the exploration intents it builds on. Written once, here; no path edits them.
      if (kind === "finding") {
        for (const [position, marker] of (input.markers ?? []).entries())
          yield* sql`INSERT INTO finding_intent_markers (
                intent_id, position, kind, text
              ) VALUES (
                ${input.intentId}, ${position}, ${marker.kind}, ${marker.text.trim()}
              )`.pipe(Effect.mapError(asDatabaseError("transaction")));
        for (const [position, linked] of (
          input.linkedIntentIds ?? []
        ).entries())
          yield* sql`INSERT INTO finding_intent_links (
                finding_intent_id, exploration_intent_id, position
              ) VALUES (${input.intentId}, ${linked}, ${position})`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
      }

      for (const [position, anchorId] of input.anchorObservationIds.entries()) {
        yield* sql`INSERT INTO intent_anchors (
                intent_id, observation_id, position, created_at
              ) VALUES (
                ${input.intentId}, ${anchorId}, ${position}, ${createdAt}
              )`.pipe(Effect.mapError(asDatabaseError("transaction")));
      }

      /*
       * The nodes it is about (surface tree ST2), resolved and written here so a path that
       * names no node fails the whole write: the refusal is the resolver's own sentence,
       * naming the nearest paths that exist, and no intent is left behind without it.
       * A caller that passes a list is held to the rule — at least one node, unless the
       * target's tree is still empty; one that passes none (a fixture, a spike) names none.
       */
      const nodes =
        input.nodes === undefined
          ? undefined
          : yield* surfaceOperations
              .writeIntentNodes({
                targetId: host.targetId,
                intentId: input.intentId,
                paths: input.nodes,
              })
              .pipe(
                Effect.catchTag("SurfaceRefused", (refused) =>
                  Effect.fail(
                    new MutationError({
                      reason: "invalid",
                      detail: `${refused.detail} Nothing was added.`,
                    }),
                  ),
                ),
              );

      const result: AddIntentResult = {
        intentId: input.intentId,
        goalId: input.goalId,
        anchoredTo: input.anchorObservationIds,
        addressesDimensionId,
        topLevel: input.anchorObservationIds.length === 0,
        replayed: false,
        ...(nodes === undefined ? {} : { nodes }),
      };

      yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${host.callerScope}, 'add_intent', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${createdAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

      // An event, and deliberately **no** outbox request. A new intent implies no
      // action outside this database: the queue of intents is the database itself
      // (§4's atomic claim), not a side-effect queue. Writing a request here would
      // make the outbox look more exercised than it is, and a mutation that was
      // obliged to write one would be a design error — this is what shows it is not.
      // Caller authority is the host's own scope, and intent and attempt are null
      // because a host-created intent has no attempt: there is nothing to fabricate.
      yield* appendEvent({
        kind: "intent.added",
        targetId: host.targetId,
        callerScope: host.callerScope,
        intentId: null,
        attemptId: null,
        operation: "add_intent",
        operationId: input.operationId,
        subjectId: input.intentId,
        payload: {
          intentId: input.intentId,
          goalId: input.goalId,
          question: input.question,
          // Only for a kind other than the default, so an exploration intent's event is
          // what it always was.
          ...(kind === "exploration" ? {} : { kind }),
          anchoredTo: input.anchorObservationIds,
          addressesDimensionId,
          topLevel: result.topLevel,
          // The paths its nodes had when it was added: what was said, not where they are
          // now — a merge or a split moves a node and its intents, and writes no event here.
          ...(nodes === undefined ? {} : { nodes }),
          // What the intent hoped to run on, for the record of what was asked. Not
          // what ran: that is `attempt.started`.
          suggestedInstanceId: input.suggestedInstanceId ?? null,
          suggestedModel: input.suggestedModel ?? null,
          suggestedModelOptions: suggestedOptions,
        },
        recordedAt: createdAt,
      });

      return result;
    });
  };

  /**
   * The host's own path: one intent, created by the process that owns the registry.
   *
   * Unchanged in behaviour by this slice. It is the browser's `POST /goals/:id/intents`
   * and the operator's authority, with no budget, no duplicate join and no goal-status
   * check — because an operator adding an intent to a goal they are about to end, or a
   * second intent on one dimension, is making a decision rather than losing track.
   */
  const addIntent = Effect.fn("ObservationStore.addIntent")(function* (
    host: HostContext,
    input: AddIntentInput,
  ) {
    const createdAt = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(addIntentWithin(host, input, createdAt, undefined))
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * The planner round's path: the same write, under the round's own authority.
   *
   * **It wraps {@link addIntentWithin} rather than reimplementing it**, which is what
   * keeps §4's anchoring rule, the receipt semantics and the `intent.added` event in one
   * place. What this adds is the three checks on {@link RoundIntentRefused} plus the
   * authority path, and all of them run inside the one transaction the write does — which
   * is the reason the budget is enforced here and not in the round's prompt: two tool
   * calls from one turn would both read "four added" and both commit a fifth if the check
   * were outside the write.
   *
   * `host` is built from the round's own caller, so the receipt key is namespaced
   * `<targetId>/round/<roundId>` and the `intent.added` event is attributed to the round.
   * That is not a convenience — it is what makes {@link countScopedIntents} a count of
   * *this round's* writes.
   *
   * **The goal is the credential's, never the payload's.** `input.goalId` is checked
   * against the round's and refused if it differs, so a tool handler that passed the wrong
   * one writes nothing. Reads a round makes may be target-scoped; its writes are
   * goal-scoped, and this is where that is enforced.
   */
  /**
   * Records how the main agent promoted an intent it just added, in the add's transaction:
   * the draft it came from, whether it needs the operator's approval (always when the round's
   * goal asks for approval on every new intent; otherwise when the main agent flagged it) and
   * its ordered workers. A refusal here rolls the intent back with it.
   *
   * `draft` is the draft `promotion.draftId` names, as the caller read it once for its
   * whole transaction ({@link draftOf}), or undefined when the round saved none by that id.
   * A used draft never reaches here: a promotion refuses it first
   * ({@link refuseKnownQuestion}) and a proposal answers with the intent it became.
   */
  const applyPromotion = (
    planner: RoundCaller,
    intentId: string,
    promotion: RoundPromotionInput,
    draft: StoredDraft | undefined,
  ) =>
    Effect.gen(function* () {
      const round = yield* roundOrFail(planner.roundId);
      const chain =
        round?.chain === null || round?.chain === undefined
          ? undefined
          : Option.getOrUndefined(decodeRoundChain(round.chain));
      const stages = yield* chainOperations.roundStages(planner.roundId);
      // The round's own agent: the main agent, and the fallback that took over from it.
      const allowed = new Set<number>(
        stages
          .filter((stage) => stage.kind === "main" || stage.kind === "fallback")
          .map((stage) => stage.stage),
      );
      // A challenger's side-quest draft (F8b fix 1, RV-M1): promoted, it is proposed.
      let draftSideQuestWhy: string | undefined;
      if (promotion.draftId !== null) {
        if (draft === undefined) {
          return yield* new ChainWriteRefused({
            reason: "unknown_draft",
            detail: `no draft ${promotion.draftId} was saved in round ${planner.roundId}; read_drafts lists this round's drafts, and nothing was created`,
          });
        }
        draftSideQuestWhy = draft.sideQuestWhy;
        allowed.add(draft.stage);
        for (const suggestion of draft.suggestions)
          allowed.add(suggestion.stage);
        yield* sql`UPDATE round_drafts SET intent_id = ${intentId}
            WHERE id = ${promotion.draftId}`.pipe(
          Effect.mapError(asDatabaseError("transaction")),
        );
      }
      // Its worker skills (findings loop F3): names the target offers its workers now.
      const chosenSkills = [...new Set(promotion.workerSkills ?? [])];
      if (chosenSkills.length > 0) {
        // bit's own worker skills first (encv D6): every worker holds them, and naming one
        // makes its brief point at it.
        const offered = [
          ...BIT_WORKER_SKILLS.map((skill) => skill.name),
          ...(yield* skillSetOperations.skillSet(planner.targetId)).skills
            .filter(
              (skill) => skill.role === "worker" && skill.problem === null,
            )
            .map((skill) => skill.name ?? skill.folder),
        ];
        const unknown = chosenSkills.filter((name) => !offered.includes(name));
        if (unknown.length > 0) {
          return yield* new ChainWriteRefused({
            reason: "worker_skills",
            detail: `${unknown.map((name) => `'${name}'`).join(", ")} ${unknown.length === 1 ? "is not a worker skill" : "are not worker skills"} this target offers. ${offered.length === 0 ? "It offers none: leave worker_skills out." : `worker_skills may name: ${offered.join(", ")}.`} Nothing was created`,
          });
        }
        for (const [position, name] of chosenSkills.entries())
          yield* sql`INSERT INTO intent_skills (intent_id, position, skill_name)
              VALUES (${intentId}, ${position}, ${name})`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
      }
      const workers: IntentWorker[] = [];
      for (const number of promotion.workerStages) {
        const stage = stages.find((each) => each.stage === number);
        if (stage === undefined || !allowed.has(number)) {
          return yield* new ChainWriteRefused({
            reason: "worker_stage",
            detail: `stage ${String(number)} may not run this intent: its workers are picked from the stage that drafted it, the stages that appended a suggestion to it, and your own (${[...allowed].sort((a, b) => a - b).join(", ") || "none"}). Leave worker_stages empty for the goal's default worker. Nothing was created`,
          });
        }
        if (workers.some((worker) => worker.stage === number)) continue;
        workers.push({
          definitionId:
            promotion.workerDefinition ??
            chain?.defaultWorker.definitionId ??
            WORKER_DEFINITION_ID,
          pill:
            stage.ran === null
              ? stage.requested
              : {
                  harness: stage.ran.instanceId,
                  model: stage.ran.modelId,
                  thinking: stage.ran.thinking,
                },
          from: "stage",
          stage: number,
        });
      }
      if (workers.length === 0 && chain !== undefined)
        workers.push({
          definitionId:
            promotion.workerDefinition ?? chain.defaultWorker.definitionId,
          pill: chain.defaultWorker.pill,
          from: "default",
          stage: null,
          ...(promotion.workerDefinition === undefined
            ? { followsDefault: true as const }
            : {}),
        });
      // In YOLO mode nothing waits for approval (round yolo1): the round's agent, which
      // would have left it to the operator, has decided it by promoting it.
      const decides = yield* decidesForOperator(planner);
      const bySettings = chain?.requireApproval === true && !decides;
      // A side-quest is held whatever the goal's setting, and says so (findings loop F8b):
      // proposed with propose_intent, or a challenger's side-quest draft promoted (fix 1).
      const sideQuest =
        promotion.sideQuest === true || draftSideQuestWhy !== undefined;
      const needsApproval = sideQuest || bySettings || promotion.needsApproval;
      const record: IntentPromotion = {
        roundId: planner.roundId,
        draftId: promotion.draftId,
        note: promotion.note,
        approvalReason: !needsApproval
          ? null
          : // propose_intent's own why (fix 2), then a side-quest draft's (fix 1).
            ((promotion.sideQuest === true ? promotion.approvalReason : null) ??
            draftSideQuestWhy ??
            promotion.approvalReason ??
            (bySettings
              ? "the goal asks for approval on every new intent"
              : "the main agent flagged it")),
        approvalBy: !needsApproval
          ? null
          : sideQuest
            ? "side_quest"
            : bySettings
              ? "settings"
              : "main_agent",
      };
      yield* sql`UPDATE intents
          SET status = ${needsApproval && !decides ? "proposed" : "open"},
              promotion = ${JSON.stringify(record)},
              workers = ${JSON.stringify(workers)}
          WHERE id = ${intentId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      if (needsApproval && decides)
        yield* yoloOperations.recordDecision({
          goalId: planner.goalId,
          targetId: planner.targetId,
          roundId: planner.roundId,
          agent: decidingAgentOf(planner),
          kind: sideQuest ? "side_quest" : "approval",
          subjectId: intentId,
          intentId,
          decision: "run",
          reason: record.approvalReason ?? "the main agent flagged it",
          at: yield* Clock.currentTimeMillis,
        });
    });

  /**
   * Whether this round's agent decides for the operator now (round yolo1): the round opened
   * in YOLO mode, and YOLO is still on. Read in the caller's transaction, so turning it off
   * holds from that moment on.
   */
  const decidesForOperator = (planner: {
    readonly roundId: string;
    readonly goalId: string;
  }) =>
    Effect.gen(function* () {
      const round = yield* roundOrFail(planner.roundId);
      const chain =
        round?.chain === null || round?.chain === undefined
          ? undefined
          : Option.getOrUndefined(decodeRoundChain(round.chain));
      if (chain?.yolo !== true) return false;
      return (yield* yoloOperations.yoloOf(planner.goalId)) !== undefined;
    });

  /** One intent's ownership and status, inside whatever transaction is in force. */
  const intentState = (intentId: string) =>
    sql<{
      target_id: string;
      goal_id: string;
      status: string;
    }>`SELECT target_id, goal_id, status FROM intents WHERE id = ${intentId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(asDatabaseError("transaction")),
    );

  /** Refuses a closing citation that is not an attempt under the round's goal. */
  const citedUnderGoal = Effect.fnUntraced(function* (
    planner: RoundCaller,
    attemptIds: readonly string[],
    answered: string,
  ) {
    for (const attemptId of attemptIds) {
      const found = yield* sql<{
        goal_id: string;
      }>`SELECT intents.goal_id AS goal_id
          FROM attempts INNER JOIN intents ON intents.id = attempts.intent_id
         WHERE attempts.id = ${attemptId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      if (found[0]?.goal_id !== planner.goalId) {
        return yield* new ChainWriteRefused({
          reason: "citation",
          detail: `'${attemptId}' is not an attempt under this goal; cite the attempts whose observations answer ${answered}`,
        });
      }
    }
  });

  const closeDraft = Effect.fn("ObservationStore.closeDraft")(function* (
    caller: CallerContext,
    input: CloseDraftInput,
  ) {
    const planner = yield* roundCallerOrFail(caller, "close a draft");
    const key = `${planner.callerScope}:close_draft:${input.operationId}`;
    const requestHash = hashRequest(planner, input);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          if (Option.isSome(existing)) {
            if (existing.value.request_hash !== requestHash) {
              return yield* new MutationError({
                reason: "conflict",
                detail: `operation ${input.operationId} was already used with different input`,
              });
            }
            return { intentId: input.intentId, replayed: true };
          }
          yield* checkRoundAuthority(planner);
          const drafts = yield* chainOperations.roundDrafts(planner.roundId);
          const draft = drafts.find((each) => each.draftId === input.draftId);
          if (draft === undefined) {
            return yield* new ChainWriteRefused({
              reason: "unknown_draft",
              detail: `no draft ${input.draftId} was saved in round ${planner.roundId}; read_drafts lists this round's drafts`,
            });
          }
          if (draft.intentId !== null) {
            return yield* new ChainWriteRefused({
              reason: "draft_used",
              detail: `draft ${input.draftId} was already promoted or closed as intent ${draft.intentId}`,
            });
          }
          if (input.attemptIds.length === 0) {
            return yield* new ChainWriteRefused({
              reason: "citation",
              detail:
                "closing a draft cites the attempts already in the graph that answer it; name at least one attempt id (list_intents and list_observations show them)",
            });
          }
          yield* citedUnderGoal(planner, input.attemptIds, "the draft");
          const now = yield* Clock.currentTimeMillis;
          const closure: IntentClosure = {
            roundId: planner.roundId,
            attemptIds: input.attemptIds,
            conditions: input.conditions,
            reason: input.reason,
            closedAt: now,
          };
          const promotion: IntentPromotion = {
            roundId: planner.roundId,
            draftId: input.draftId,
            note: input.reason,
            approvalReason: null,
            approvalBy: null,
          };
          yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
                addresses_dimension, status, promotion, workers, closure)
              VALUES (${input.intentId}, ${planner.goalId}, ${planner.targetId},
                      ${draft.thesis}, ${now}, NULL, 'closed_by_planner',
                      ${JSON.stringify(promotion)}, ${JSON.stringify([])},
                      ${JSON.stringify(closure)})`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          // A closed draft is about what it was closed against (surface tree ST2): the
          // nodes of the intents whose attempts it cites.
          yield* surfaceOperations.copyIntentNodes({
            intentId: input.intentId,
            attemptIds: input.attemptIds,
          });
          yield* sql`UPDATE round_drafts SET intent_id = ${input.intentId}
              WHERE id = ${input.draftId}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const result = { intentId: input.intentId };
          yield* sql`INSERT INTO command_receipts (
                key, caller_scope, operation, operation_id, request_hash, result,
                created_at
              ) VALUES (
                ${key}, ${planner.callerScope}, 'close_draft', ${input.operationId},
                ${requestHash}, ${JSON.stringify(result)}, ${now}
              )`.pipe(Effect.mapError(asDatabaseError("transaction")));
          yield* appendEvent({
            kind: "intent.closed_by_planner",
            targetId: planner.targetId,
            callerScope: planner.callerScope,
            intentId: null,
            attemptId: null,
            operation: "close_draft",
            operationId: input.operationId,
            subjectId: input.intentId,
            payload: {
              intentId: input.intentId,
              goalId: planner.goalId,
              roundId: planner.roundId,
              draftId: input.draftId,
              question: draft.thesis,
              attemptIds: input.attemptIds,
            },
            recordedAt: now,
          });
          return { intentId: input.intentId, replayed: false };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * What a round's order or withdrawal has to know about one intent (round intentorder):
   * whose it is, where it stands, and whether the operator put it there.
   */
  const intentStanding = Effect.fnUntraced(function* (intentId: string) {
    const rows = yield* sql<{
      goal_id: string;
      target_id: string;
      status: string;
      claimed_by_attempt_id: string | null;
      question: string;
      promotion: string | null;
      last_kind: string | null;
      operator_moved: number;
      rejection: string | null;
    }>`SELECT goal_id, target_id, status, claimed_by_attempt_id, question, promotion,
          (SELECT events.kind FROM events
            WHERE events.subject_id = intents.id
              AND events.kind IN ${sql.in(LEAVE_KINDS)}
            ORDER BY events.sequence DESC LIMIT 1) AS last_kind,
          EXISTS (SELECT 1 FROM events
            WHERE events.subject_id = intents.id
              AND events.kind IN ('intent.approved', 'intent.reopened')
              AND COALESCE(events.caller_scope, '') NOT LIKE '%/round/%')
            AS operator_moved, rejection
        FROM intents WHERE id = ${intentId}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    return rows[0];
  });

  /**
   * Why an intent does not wait to start, in words both `set_intent_order`'s skipped list
   * and `withdraw_intent`'s refusal use; `undefined` when it does wait. A `proposed` one is
   * the caller's to tell apart: a list may name it, a withdrawal may not.
   */
  const whyNotWaiting = (standing: {
    readonly status: string;
    readonly claimed_by_attempt_id: string | null;
    readonly last_kind: string | null;
    readonly rejection: string | null;
  }): string | undefined => {
    if (standing.status === "claimed")
      return `it already started: attempt ${standing.claimed_by_attempt_id ?? "(unrecorded)"} holds it`;
    if (standing.status.startsWith("completed_"))
      return `it already ended ${standing.status}`;
    if (standing.status === "rejected")
      return `${rejectedByWords(rejectionOf(standing.rejection))} rejected it`;
    if (standing.status === "closed_by_planner")
      return "a planner round already closed it";
    if (standing.status !== "open") return `its status is ${standing.status}`;
    if (standing.last_kind === TRIAGE_HOLD_KIND)
      return "a positive recorded under it waits for triage, which decides what becomes of it";
    if (CHAIN_LEFT_OPEN_KINDS.some((kind) => kind === standing.last_kind))
      return "its workers ended without an outcome, and it waits for the operator to resume it";
    return undefined;
  };

  /** Refuses a write about a goal's waiting work once the goal has ended. */
  const goalStillOpen = Effect.fnUntraced(function* (
    planner: RoundCaller,
    write: string,
  ) {
    const goal = yield* goalAuthorityRow(planner.goalId).pipe(
      Effect.mapError(lift("goals", planner.goalId)),
    );
    if (Option.isSome(goal) && !goalIsOpen(goal.value.status))
      return yield* new RoundIntentRefused({
        reason: "goal_ended",
        roundId: planner.roundId,
        duplicateOf: null,
        detail: `goal ${planner.goalId} is ${goal.value.status}: nothing starts under it any more, so there is nothing to ${write}. Nothing was recorded; you can still record your disposition`,
      });
  });

  const setIntentOrder = Effect.fn("ObservationStore.setIntentOrder")(
    function* (caller: CallerContext, input: SetIntentOrderInput) {
      const planner = yield* roundCallerOrFail(
        caller,
        "order a goal's intents",
      );
      const key = `${planner.callerScope}:set_intent_order:${input.operationId}`;
      const requestHash = hashRequest(planner, input);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              if (existing.value.request_hash !== requestHash) {
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used with different input; use a new operation_id for a new order`,
                });
              }
              const stored = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(SetIntentOrderReceipt),
              )(existing.value.result).pipe(
                Effect.mapError(lift("command_receipts", key)),
              );
              return {
                ...stored,
                replayed: true,
              } satisfies SetIntentOrderResult;
            }
            yield* checkRoundAuthority(planner);
            yield* goalStillOpen(planner, "order");

            const standings = new Map<
              string,
              Effect.Success<ReturnType<typeof intentStanding>>
            >();
            for (const intentId of new Set(input.intentIds))
              standings.set(intentId, yield* intentStanding(intentId));
            // Another goal's intent reads as an unknown one: a planner is told nothing about
            // work that is not its goal's.
            const unknown = [...standings].flatMap(([intentId, standing]) =>
              standing === undefined ||
              standing.goal_id !== planner.goalId ||
              standing.target_id !== planner.targetId
                ? [intentId]
                : [],
            );
            const twice = [
              ...new Set(
                input.intentIds.filter(
                  (intentId, at) => input.intentIds.indexOf(intentId) !== at,
                ),
              ),
            ];
            if (unknown.length > 0 || twice.length > 0) {
              const quoted = (ids: readonly string[]) =>
                ids.map((intentId) => `'${intentId}'`).join(", ");
              return yield* new ChainWriteRefused({
                reason: unknown.length > 0 ? "unknown_intent" : "invalid",
                detail: [
                  ...(unknown.length === 0
                    ? []
                    : [
                        `intent_ids names ${quoted(unknown)}, no intent of this goal (list_intents gives the ids)`,
                      ]),
                  ...(twice.length === 0
                    ? []
                    : [`intent_ids lists ${quoted(twice)} more than once`]),
                  "nothing was saved and the last order stands",
                ].join("; "),
              });
            }

            const skipped: { intentId: string; why: string }[] = [];
            const awaitingApproval: string[] = [];
            const saved: string[] = [];
            for (const [intentId, standing] of standings) {
              if (standing === undefined) continue;
              if (standing.status === "proposed") {
                awaitingApproval.push(intentId);
                saved.push(intentId);
                continue;
              }
              const why = whyNotWaiting(standing);
              if (why === undefined) saved.push(intentId);
              else skipped.push({ intentId, why });
            }

            const now = yield* Clock.currentTimeMillis;
            // The goal's latest list wins whole. One that names nothing is no list at all.
            yield* (
              saved.length === 0
                ? sql`DELETE FROM intent_orders WHERE goal_id = ${planner.goalId}`
                : sql`INSERT INTO intent_orders (goal_id, intent_ids, reason, round_id, saved_at)
                    VALUES (${planner.goalId}, ${JSON.stringify(saved)}, ${input.reason},
                            ${planner.roundId}, ${now})
                    ON CONFLICT (goal_id) DO UPDATE SET
                      intent_ids = excluded.intent_ids, reason = excluded.reason,
                      round_id = excluded.round_id, saved_at = excluded.saved_at`
            ).pipe(Effect.mapError(asDatabaseError("transaction")));
            const listed = new Set(saved);
            const result = {
              runOrder: (yield* goalLoopOperations.dispatchableIntents(
                planner.goalId,
              )).map(({ intentId }) => ({
                intentId,
                listed: listed.has(intentId),
              })),
              awaitingApproval,
              skipped,
            };
            yield* sql`INSERT INTO command_receipts (
                  key, caller_scope, operation, operation_id, request_hash, result,
                  created_at
                ) VALUES (
                  ${key}, ${planner.callerScope}, 'set_intent_order', ${input.operationId},
                  ${requestHash}, ${JSON.stringify(result)}, ${now}
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            yield* appendEvent({
              kind: "plan.order.set",
              targetId: planner.targetId,
              callerScope: planner.callerScope,
              intentId: null,
              attemptId: null,
              operation: "set_intent_order",
              operationId: input.operationId,
              subjectId: planner.goalId,
              payload: {
                goalId: planner.goalId,
                roundId: planner.roundId,
                intentIds: saved,
                reason: input.reason,
              },
              recordedAt: now,
            });
            return {
              ...result,
              replayed: false,
            } satisfies SetIntentOrderResult;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  const withdrawIntent = Effect.fn("ObservationStore.withdrawIntent")(
    function* (caller: CallerContext, input: WithdrawIntentInput) {
      const planner = yield* roundCallerOrFail(caller, "withdraw an intent");
      const key = `${planner.callerScope}:withdraw_intent:${input.operationId}`;
      const requestHash = hashRequest(planner, input);
      const { intentId } = input;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              if (existing.value.request_hash !== requestHash) {
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used with different input; use a new operation_id for another withdrawal`,
                });
              }
              return { intentId, replayed: true };
            }
            yield* checkRoundAuthority(planner);
            yield* goalStillOpen(planner, "withdraw");
            const standing = yield* intentStanding(intentId);
            if (
              standing === undefined ||
              standing.goal_id !== planner.goalId ||
              standing.target_id !== planner.targetId
            )
              return yield* new ChainWriteRefused({
                reason: "unknown_intent",
                detail: `'${intentId}' is no intent of this goal (list_intents gives the ids). Nothing was withdrawn`,
              });
            const notWaiting = (why: string, instead: string) =>
              new ChainWriteRefused({
                reason: "not_waiting",
                detail: `intent ${intentId} was not withdrawn: ${why}. ${instead}`,
              });
            if (
              standing.status === "proposed" &&
              (yield* decidesForOperator(planner))
            )
              return yield* notWaiting(
                "it is proposed, so it has not been decided whether it runs",
                `Decide that: decide_waiting with item_id ${intentId} and decision "run" or "decline"`,
              );
            if (standing.status === "proposed")
              return yield* notWaiting(
                "it is proposed, and whether it runs is the operator's decision",
                "Leave it to them; you may still give it a place with set_intent_order, which it takes once approved",
              );
            const why = whyNotWaiting(standing);
            if (why !== undefined)
              return yield* notWaiting(
                why,
                standing.status === "claimed"
                  ? "Only an intent that has not started can be withdrawn. Stopping a running worker is the butler's decision, in a round's first stage; otherwise leave it, and its result reaches a later round"
                  : standing.status === "open"
                    ? "Leave it as it is: nothing starts it meanwhile"
                    : "There is nothing left to withdraw",
              );
            if (standing.last_kind === "intent.chain.wound_down")
              return yield* notWaiting(
                "a worker began it before the goal was paused, and bit resumes that work first",
                "Leave it, and its result reaches a later round",
              );
            // No promotion: no planner round decided on it — the operator added it, in the
            // app or through the goal's own chat (what the intents page says "You" for).
            if (standing.promotion === null || standing.operator_moved === 1)
              return yield* new ChainWriteRefused({
                reason: "operators_intent",
                detail: `intent ${intentId} was not withdrawn: the operator ${standing.promotion === null ? "added" : "approved or reopened"} it, so withdrawing it is not a planner's decision. If it should run after the others, put it last with set_intent_order`,
              });
            yield* citedUnderGoal(
              planner,
              input.attemptIds,
              "this intent or make it pointless",
            );
            const now = yield* Clock.currentTimeMillis;
            const closure: IntentClosure = {
              roundId: planner.roundId,
              attemptIds: input.attemptIds,
              conditions: "",
              reason: input.reason,
              closedAt: now,
            };
            // Conditional on `open`, as a claim's own update is: whichever of the two is
            // written first, the other finds the intent no longer open.
            const taken = yield* sql<{ id: string }>`UPDATE intents
                SET status = 'closed_by_planner', closure = ${JSON.stringify(closure)}
                WHERE id = ${intentId} AND status = 'open'
                RETURNING id`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            if (taken.length === 0)
              return yield* notWaiting(
                "it started while this was written",
                "Leave it, and its result reaches a later round",
              );
            yield* sql`INSERT INTO command_receipts (
                  key, caller_scope, operation, operation_id, request_hash, result,
                  created_at
                ) VALUES (
                  ${key}, ${planner.callerScope}, 'withdraw_intent', ${input.operationId},
                  ${requestHash}, ${JSON.stringify({ intentId })}, ${now}
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            yield* appendEvent({
              kind: "intent.closed_by_planner",
              targetId: planner.targetId,
              callerScope: planner.callerScope,
              intentId: null,
              attemptId: null,
              operation: "withdraw_intent",
              operationId: input.operationId,
              subjectId: intentId,
              payload: {
                intentId,
                goalId: planner.goalId,
                roundId: planner.roundId,
                withdrawn: true,
                question: standing.question,
                attemptIds: input.attemptIds,
                reason: input.reason,
              },
              recordedAt: now,
            });
            return { intentId, replayed: false };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** The operator's two moves on an intent the planner decided about: reopen and approve. */
  const operatorIntentMove = (
    host: HostContext,
    intentId: string,
    move: {
      readonly from: readonly IntentStatus[];
      readonly kind: "intent.reopened" | "intent.approved";
      readonly operation: "reopen_intent" | "approve_intent";
      readonly words: string;
    },
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const found = yield* intentState(intentId);
          if (found === undefined || found.target_id !== host.targetId) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `no intent ${intentId} exists in target ${host.targetId}`,
            });
          }
          const goal = yield* goalAuthorityRow(found.goal_id).pipe(
            Effect.mapError(lift("goals", found.goal_id)),
          );
          if (Option.isSome(goal) && !goalIsOpen(goal.value.status)) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `goal ${found.goal_id} is ${goal.value.status}, so its intents can no longer be ${move.words}`,
            });
          }
          if (!move.from.includes(found.status as IntentStatus)) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `intent ${intentId} is ${found.status}; only a ${move.kind === "intent.approved" ? "proposed" : "completed, rejected or planner-closed"} intent can be ${move.words}`,
            });
          }
          const now = yield* Clock.currentTimeMillis;
          // Reopen keeps the intent's history, its attempts and its earlier outcome (the events
          // and the attempt rows); the live columns are cleared so it reads as open.
          yield* sql`UPDATE intents
              SET status = 'open', rejection = NULL, completed_at = NULL,
                  chain_next = NULL, turn_at = NULL
              WHERE id = ${intentId} AND status = ${found.status}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          yield* appendEvent({
            kind: move.kind,
            targetId: host.targetId,
            callerScope: host.callerScope,
            intentId: null,
            attemptId: null,
            operation: move.operation,
            operationId: null,
            subjectId: intentId,
            payload: { intentId, goalId: found.goal_id, from: found.status },
            recordedAt: now,
          });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );

  const reopenIntent = Effect.fn("ObservationStore.reopenIntent")(function* (
    host: HostContext,
    intentId: string,
  ) {
    yield* operatorIntentMove(host, intentId, {
      from: [
        "closed_by_planner",
        "completed_positive",
        "completed_inconclusive",
        "completed_negative",
        "rejected",
      ],
      kind: "intent.reopened",
      operation: "reopen_intent",
      words: "reopened",
    });
  });

  const approveIntent = Effect.fn("ObservationStore.approveIntent")(function* (
    host: HostContext,
    intentId: string,
  ) {
    yield* operatorIntentMove(host, intentId, {
      from: ["proposed"],
      kind: "intent.approved",
      operation: "approve_intent",
      words: "approved",
    });
  });

  /**
   * What a round's intent must carry for its kind (findings loop F5), checked in the add's
   * transaction before anything is written:
   *
   * - **finding** — at least one `present`, one `absent` and one `negative_control` marker,
   *   none blank or over {@link MARKER_TEXT_MAX_CHARS} characters; and at least one linked
   *   intent, each an **exploration intent of this goal with at least one observation**.
   *   Closure is not required: a finding intent may build on an exploration that is still
   *   open, but never on one nothing was recorded under — there would be nothing to build
   *   on. Links to another goal's intents arrive with reads across goals (F8).
   * - **fact_check** — a statement to check, and, when it names one, an approved fact of
   *   this target (surface tree ST4).
   * - any other kind carries nothing more.
   */
  const checkIntentKind = Effect.fnUntraced(function* (
    goalId: string,
    targetId: string,
    input: AddIntentInput,
  ) {
    const kind = input.kind ?? "exploration";
    if (kind === "fact_check") {
      if ((input.statement ?? "").trim() === "")
        return yield* new IntentKindRefused({
          reason: "statement",
          detail:
            "statement is empty: say what is to be checked as one statement a worker can confirm or fail to confirm with a handful of requests. Nothing was created",
        });
      const factId = (input.factId ?? "").trim();
      if (
        factId !== "" &&
        !(yield* factOperations.isApprovedFact(targetId, factId))
      )
        return yield* new IntentKindRefused({
          reason: "fact",
          detail: `fact_id '${factId}' is not an approved fact of this target: name one by its id as your FACTS block or read_facts prints it, or leave fact_id out when the statement is not one of the operator's facts. Nothing was created`,
        });
      return;
    }
    if (kind !== "finding") return;
    const markers = input.markers ?? [];
    for (const each of ["present", "absent", "negative_control"] as const) {
      if (!markers.some((marker) => marker.kind === each))
        return yield* new IntentKindRefused({
          reason: "markers",
          detail: `a finding intent declares its markers before any worker runs, and this one has no ${MARKER_KIND_LABELS[each].toLowerCase()} marker. Give at least one of each: present_markers (what a worker sees when the claim holds), absent_markers (what it sees when the claim is false — not merely the lack of the present marker) and negative_controls (the request that proves the test itself worked). Nothing was created`,
        });
    }
    for (const marker of markers) {
      const text = marker.text.trim();
      if (text === "" || Array.from(text).length > MARKER_TEXT_MAX_CHARS)
        return yield* new IntentKindRefused({
          reason: "markers",
          detail: `${text === "" ? `a ${MARKER_KIND_LABELS[marker.kind].toLowerCase()} marker is blank` : `a ${MARKER_KIND_LABELS[marker.kind].toLowerCase()} marker is ${String(Array.from(text).length)} characters`}: a marker is one thing a worker can point at in a response, in at most ${String(MARKER_TEXT_MAX_CHARS)} characters. Nothing was created`,
        });
    }
    const linked = input.linkedIntentIds ?? [];
    if (linked.length === 0)
      return yield* new IntentKindRefused({
        reason: "linked_intents",
        detail:
          "a finding intent builds on exploration intents, and linked_intent_ids names none. Name the exploration intents of this goal whose observations point at the claim (list_intents gives their ids); each needs at least one observation. Nothing was created",
      });
    const seen = new Set<string>();
    for (const linkedId of linked) {
      if (seen.has(linkedId))
        return yield* new IntentKindRefused({
          reason: "linked_intents",
          detail: `linked_intent_ids lists '${linkedId}' twice. Nothing was created`,
        });
      seen.add(linkedId);
      const rows = yield* sql<{
        goal_id: string;
        kind: string;
        observations: number;
      }>`SELECT intents.goal_id AS goal_id, intents.kind AS kind,
            (SELECT COUNT(*) FROM counted_observations
              WHERE counted_observations.intent_id = intents.id
                AND NOT ${REFUSED_OBSERVATION("counted_observations")}) AS observations
          FROM intents WHERE intents.id = ${linkedId}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      const row = rows[0];
      // An id of another goal reads exactly like an unknown one: nothing of it is named.
      if (row === undefined || row.goal_id !== goalId)
        return yield* new IntentKindRefused({
          reason: "linked_intents",
          detail: `'${linkedId}' is not an intent of this goal. A finding intent links only its own goal's exploration intents; list_intents gives their ids. Nothing was created`,
        });
      if (row.kind !== "exploration")
        return yield* new IntentKindRefused({
          reason: "linked_intents",
          detail: `intent ${linkedId} is ${row.kind === "finding" ? "a finding" : row.kind === "fact_check" ? "a fact-check" : "a verification"} intent. A finding intent builds on exploration intents: link the ones whose observations point at the claim. Nothing was created`,
        });
      if (Number(row.observations) === 0)
        return yield* new IntentKindRefused({
          reason: "linked_intents",
          detail: `intent ${linkedId} has no observation yet, so there is nothing to build a finding intent on. Link an exploration intent that has recorded at least one observation — it need not be completed — or wait for this one's worker to record something. Nothing was created`,
        });
    }
  });

  /**
   * The round's own checks on an intent it adds (§4, decision 10), in three parts, so that a
   * side-quest's duplicate answer (findings loop F8b) comes after the first and before the
   * budget:
   *
   * - `authority` — the goal is the credential's; the round is running under its fence; the
   *   goal is open;
   * - `allowance` — the budget is not spent; the kind carries what it must;
   * - `afterDimension` — once its dimension resolved, no live intent of the goal is out on it.
   */
  const roundIntentChecks = (planner: RoundCaller, input: AddIntentInput) => ({
    authority: Effect.gen(function* () {
      if (input.goalId !== planner.goalId) {
        return yield* new MutationError({
          reason: "unauthorized",
          detail: `round ${planner.roundId} plans goal ${planner.goalId} and may not add an intent under goal ${input.goalId}; a round's writes are scoped to the goal its credential names, and nothing was recorded`,
        });
      }
      // The round exists, is this target's and this goal's, is still `running`, and
      // its fence is the credential's. Four checks, and the goal's status is
      // deliberately not one of them — see `RoundIntentRefused.goal_ended` for why it
      // is checked here instead.
      yield* checkRoundAuthority(planner);
      const goal = yield* goalAuthorityRow(planner.goalId).pipe(
        Effect.mapError(lift("goals", planner.goalId)),
      );
      if (Option.isSome(goal) && !goalIsOpen(goal.value.status)) {
        return yield* new RoundIntentRefused({
          reason: "goal_ended",
          roundId: planner.roundId,
          duplicateOf: null,
          detail: `goal ${planner.goalId} is ${goal.value.status}, so no new work is dispatched under it and this intent was NOT created. You may still record this round's disposition; nothing you add now would be run.`,
        });
      }
    }),
    allowance: Effect.gen(function* () {
      const round = yield* checkRoundAuthority(planner);
      const counted = yield* countScopedIntents(planner.callerScope).pipe(
        Effect.mapError(lift("command_receipts", planner.callerScope)),
      );
      if (counted.added >= round.budget) {
        return yield* new RoundIntentRefused({
          reason: "budget_spent",
          roundId: planner.roundId,
          duplicateOf: null,
          detail: `this round's budget of ${String(round.budget)} intent(s) is spent — you have already added ${String(counted.added)} — so this one was NOT created. Stop adding intents and record this round's disposition: 'actionable' is the right answer when the intents you did add are worth running. The budget is a property of the round, so a new operation id will not raise it.`,
        });
      }
      // What its kind must carry (findings loop F5), before anything is written.
      yield* checkIntentKind(planner.goalId, planner.targetId, input);
    }),
    afterDimension: (addressesDimensionId: string | null) =>
      Effect.gen(function* () {
        if (addressesDimensionId === null) return;
        const clash = yield* findLiveIntentForDimension({
          goalId: planner.goalId,
          dimensionId: addressesDimensionId,
        }).pipe(Effect.mapError(lift("intents", addressesDimensionId)));
        if (Option.isNone(clash)) return;
        return yield* new RoundIntentRefused({
          reason: "duplicate",
          roundId: planner.roundId,
          duplicateOf: clash.value.id,
          detail: `intent ${clash.value.id} is already ${clash.value.status} against '${input.addressesDimension ?? addressesDimensionId}' under this goal, asking: ${clash.value.question}. Two live intents on one untested dimension are two runs answering one question, so this one was NOT created. Address a different dimension, or add a top-level direction with no dimension at all.`,
        });
      }),
  });

  /**
   * The goal's intents that already ask `question` (findings loop F8b), oldest first: the same
   * question by {@link sideQuestKey}, and proposed, open, running or rejected — proposed and
   * declined side-quests, and any intent of the goal still out or ruled out. A completed or
   * planner-closed one is not among them: its question was answered or closed by evidence,
   * and asking it again is the planner's call.
   */
  const sameQuestion = (goalId: string, question: string) =>
    Effect.gen(function* () {
      const key = sideQuestKey(question);
      const rows =
        yield* sql<KnownIntentRow>`SELECT id, question, status, promotion, rejection
          FROM intents
          WHERE goal_id = ${goalId}
            AND status IN ('proposed', 'open', 'claimed', 'rejected')
            AND NOT ${LEFT_BY_A_REFUSAL}
          ORDER BY created_at, id`.pipe(
          Effect.mapError(asDatabaseError("transaction")),
        );
      return rows
        .filter((row) => sideQuestKey(row.question) === key)
        .map(knownIntent);
    });

  /** The intent a draft became (F8b fix 2, RV2-L1), as {@link sameQuestion} gives one. */
  const intentADraftBecame = (intentId: string) =>
    sql<KnownIntentRow>`SELECT id, question, status, promotion, rejection
        FROM intents WHERE id = ${intentId}`.pipe(
      Effect.map((rows) => rows.map(knownIntent)[0]),
      Effect.mapError(asDatabaseError("transaction")),
    );

  /**
   * A draft that already became an intent is not promoted again (F8b fix 2, RV2-L1): a draft
   * is at most one intent, promoted, closed or proposed with `propose_intent`'s
   * `from_draft_id`. Refused naming that intent, **before the round's allowance**, so a second
   * try spends no budget and is not told the budget is spent.
   */
  const draftUsedRefusal = (
    planner: RoundCaller,
    draftId: string,
    intentId: string,
  ) =>
    Effect.gen(function* () {
      const used: KnownIntent | undefined = yield* intentADraftBecame(intentId);
      // The fallback may decide again what a refusal shaped (round fallback1): with an
      // intent of its own, so the draft keeps the main agent's closing and its reason.
      if (planner.fallback === true && used?.status === "closed_by_planner")
        return yield* new ChainWriteRefused({
          reason: "draft_used",
          detail: `draft ${draftId} was closed (as ${intentId}), so nothing was created and no budget was spent. A closed draft keeps its reason. Where the main agent's refusal shaped that decision, create the intent without from_draft_id and say in its note what you decided again; else leave the draft closed.`,
        });
      return yield* new ChainWriteRefused({
        reason: "draft_used",
        detail: `draft ${draftId} already became intent ${intentId}${used === undefined ? "" : ` (${intentStatusWords(used)}), asking: ${used.question}`}. A draft becomes at most one intent, so nothing was created and no budget was spent: do not promote or propose this draft again, in these words or others.`,
      });
    });

  /**
   * The draft `draftId` names in the round, or undefined: read **once** per transaction
   * and handed to every check and write that needs it (Follow-ups C, F8b review 3).
   */
  const draftOf = (roundId: string, draftId: string | null) =>
    Effect.gen(function* () {
      if (draftId === null) return undefined;
      return (yield* chainOperations.roundDrafts(roundId)).find(
        (each) => each.draftId === draftId,
      );
    });

  /**
   * A round's intent whose question the goal already has, by the side-quest rule (findings
   * loop F8b fix 1), is refused naming that intent; nothing is created:
   *
   * - **a challenger's side-quest draft** promoted is proposed as `propose_intent` proposes
   *   (RV-M1), so it meets the same duplicate rule: any intent of the goal still proposed, out
   *   or ruled out that asks it ({@link sameQuestion});
   * - **any other intent** is refused only when its question is a side-quest the operator
   *   declined (RV-L2), with the decline's reason: a declined side-quest is not run by another
   *   door.
   */
  const refuseKnownQuestion = (
    planner: RoundCaller,
    input: AddIntentInput,
    draft: StoredDraft | undefined,
  ) =>
    Effect.gen(function* () {
      if (draft !== undefined && draft.intentId !== null)
        return yield* draftUsedRefusal(planner, draft.draftId, draft.intentId);
      const same = yield* sameQuestion(planner.goalId, input.question);
      if (same.length === 0) return;
      // A side-quest the operator has not answered yet, or declined (fix 2, RV2-L2).
      const sideQuest = same.find(
        (each) =>
          isSideQuest(each) &&
          (each.status === "proposed" || isDeclinedProposal(each)),
      );
      const known = draft?.sideQuestWhy === undefined ? sideQuest : same[0];
      if (known === undefined) return;
      const decline =
        known.status === "rejected" && known.rejection !== null
          ? ` ${startUpper(rejectedByWords(known.rejection))} ${isDeclinedProposal(known) ? "declined" : "rejected"} it${isSideQuest(known) ? " as a side-quest" : ""}, for this reason: ${known.rejection.reason}`
          : "";
      return yield* new RoundIntentRefused({
        reason: "duplicate",
        roundId: planner.roundId,
        duplicateOf: known.intentId,
        detail:
          draft?.sideQuestWhy !== undefined
            ? `draft ${draft.draftId} is a side-quest, and this goal already has its question: intent ${known.intentId} is ${intentStatusWords(known)}, asking: ${known.question}.${decline} So nothing was proposed. Leave the draft, or close it.`
            : known.status === "proposed"
              ? `this question is already proposed to the operator as a side-quest (intent ${known.intentId}, asking: ${known.question}), waiting for their answer. So this intent was NOT created: a side-quest is not run unless the operator approves it, and then it opens in this goal. Do not create or propose it again, in these words or others.`
              : `${rejectedByWords(known.rejection)} declined this question as a side-quest (intent ${known.intentId}, asking: ${known.question}), for this reason: ${known.rejection?.reason ?? ""} So this intent was NOT created. Do not create or propose it again, in these words or others.`,
      });
    });

  const addRoundIntent = Effect.fn("ObservationStore.addRoundIntent")(
    function* (
      caller: CallerContext,
      input: AddIntentInput,
      promotion?: RoundPromotionInput,
    ) {
      const planner = yield* roundCallerOrFail(caller, "add an intent");
      const createdAt = yield* Clock.currentTimeMillis;
      const host: HostContext = {
        callerScope: planner.callerScope,
        targetId: planner.targetId,
      };
      const checks = roundIntentChecks(planner, input);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // The draft it is promoted from, read once for the checks and the promotion.
            const draft = yield* draftOf(
              planner.roundId,
              promotion?.draftId ?? null,
            );
            const result = yield* addIntentWithin(host, input, createdAt, {
              beforeValidation: checks.authority.pipe(
                Effect.andThen(refuseKnownQuestion(planner, input, draft)),
                Effect.andThen(checks.allowance),
              ),
              afterDimension: checks.afterDimension,
            });
            // What the main agent decided about it (goal-loop slice 4a). Not on a replay:
            // the original write recorded it, and a retry changes nothing.
            if (promotion !== undefined && !result.replayed)
              yield* applyPromotion(planner, input.intentId, promotion, draft);
            /*
             * A retry that names other worker skills is a conflict, not a replay (F3
             * review 1, N1): the answer does not show the list, so `replayed: true` would
             * tell a planner its correction was taken when the first list stays.
             */
            if (promotion !== undefined && result.replayed) {
              const stored = (yield* sql<{
                skill_name: string;
              }>`SELECT skill_name FROM intent_skills
                  WHERE intent_id = ${result.intentId} ORDER BY position`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              )).map((row) => row.skill_name);
              const asked = [...new Set(promotion.workerSkills ?? [])];
              if (
                asked.length !== stored.length ||
                asked.some((name, index) => name !== stored[index])
              )
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used with different input: it created intent ${result.intentId} with worker_skills [${stored.join(", ")}], and a retry does not change them. Use a new operation_id for a new intent`,
                });
            }
            /**
             * The budget, read back **inside the same transaction as the write**.
             *
             * Not a second call the handler makes afterwards, and the difference is not
             * tidiness: a sweep that settled this round between the write and a follow-up
             * read would make that read refuse `stale`, and the planner would be told its
             * successful creation had failed. In here the count sees the receipt this
             * transaction just wrote — and on a *replay* it sees the one the original
             * wrote — so the number is right on both paths.
             */
            const round = yield* roundOrFail(planner.roundId);
            const counted = yield* countScopedIntents(planner.callerScope).pipe(
              Effect.mapError(lift("command_receipts", planner.callerScope)),
            );
            if (round === undefined) {
              // Unreachable: the write above went through the round's authority path,
              // which reads this row. Reported rather than defaulted, because a budget
              // invented for a row that is not there is a budget nobody can check.
              return yield* new MutationError({
                reason: "stale",
                detail: `round ${planner.roundId} is no longer recorded in this target; the intent was written but its budget could not be read back`,
              });
            }
            return {
              ...result,
              budget: round.budget,
              intentsAdded: counted.added,
            };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * A round's main agent proposes a side-quest (findings loop F8b): an exploration intent
   * outside the goal's objective, held `proposed` for the operator whatever the goal's
   * approval setting, marked `approvalBy: "side_quest"` with the why as its reason. No worker
   * claims a proposed intent; the operator approves it (`approveIntent`, it opens here) or
   * declines it with a reason (`rejectIntent`).
   *
   * In one transaction, in this order:
   *
   * 1. Its own receipt (`propose_intent:<operation id>`): an exact retry answers what the first
   *    call answered — a new intent or an existing one — and a different input is `conflict`.
   * 2. The round's authority and the goal's status ({@link roundIntentChecks}' `authority`).
   * 3. **The same question already there** ({@link sameQuestion}): answered with that intent,
   *    nothing created, no budget spent. The receipt is written, so a retry answers the same
   *    even after the existing one moves on.
   * 4. Otherwise `whenNew` — the caller's own refusal of a new proposal, which the planner
   *    tool uses for read-before-build, so a known question is answered before it — then the
   *    ordinary round add with the round's `allowance` (a proposal counts against the round's
   *    limit as any intent does) and the side-quest promotion; then the receipt.
   *
   * **From a draft** (`draftId`, F8b fix 2, RV2-L1): a draft of this round the side-quest
   * came from. A new proposal links it, as promoting it would — the draft is used, and the
   * proposal's `promotion.draftId` names it — so the one direction is one proposal: a later
   * promotion of the draft is refused naming it ({@link draftUsedRefusal}), and a later
   * proposal from it is answered with it at step 3, whatever its words. A draft this round
   * did not save is refused `unknown_draft`. A draft that was already promoted or closed
   * answers with the intent it became, like a known question; a known question from an
   * unused draft is answered without linking the draft.
   */
  const proposeRoundIntent = Effect.fn("ObservationStore.proposeRoundIntent")(
    function* <E = never>(
      caller: CallerContext,
      input: AddIntentInput,
      why: string,
      whenNew: Effect.Effect<void, E> = Effect.void,
      draftId: string | null = null,
    ) {
      const planner = yield* roundCallerOrFail(caller, "propose an intent");
      const createdAt = yield* Clock.currentTimeMillis;
      const host: HostContext = {
        callerScope: planner.callerScope,
        targetId: planner.targetId,
      };
      const key = `${planner.callerScope}:propose_intent:${input.operationId}`;
      const requestHash = hashRequest(
        { callerScope: planner.callerScope, targetId: planner.targetId },
        { input, why, draftId },
      );
      const checks = roundIntentChecks(planner, input);
      const budgetNow = Effect.gen(function* () {
        const round = yield* roundOrFail(planner.roundId);
        const counted = yield* countScopedIntents(planner.callerScope).pipe(
          Effect.mapError(lift("command_receipts", planner.callerScope)),
        );
        return { budget: round?.budget ?? 0, intentsAdded: counted.added };
      });
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              if (existing.value.request_hash !== requestHash)
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used with different input`,
                });
              const original = yield* replayResult(
                key,
                ProposeIntentReceipt,
                existing.value.result,
              );
              return {
                ...original,
                replayed: true,
                ...(yield* budgetNow),
              } satisfies ProposeIntentResult;
            }
            yield* checks.authority;
            const draft = yield* draftOf(planner.roundId, draftId);
            if (draftId !== null && draft === undefined)
              return yield* new ChainWriteRefused({
                reason: "unknown_draft",
                detail: `no draft ${draftId} was saved in round ${planner.roundId}; read_drafts lists this round's drafts, and nothing was proposed`,
              });
            const match =
              draft?.intentId === null || draft?.intentId === undefined
                ? (yield* sameQuestion(planner.goalId, input.question))[0]
                : yield* intentADraftBecame(draft.intentId);
            let stored: typeof ProposeIntentReceipt.Type;
            if (match !== undefined) {
              stored = {
                intentId: match.intentId,
                status: match.status,
                existing: true,
                rejectionReason: match.rejection?.reason ?? null,
                question: match.question,
                nodes: yield* surfaceOperations.intentNodePaths(match.intentId),
              };
            } else {
              yield* whenNew;
              const added = yield* addIntentWithin(host, input, createdAt, {
                beforeValidation: checks.allowance,
                afterDimension: checks.afterDimension,
              });
              if (!added.replayed)
                yield* applyPromotion(
                  planner,
                  input.intentId,
                  {
                    draftId: draft?.draftId ?? null,
                    note: null,
                    needsApproval: true,
                    approvalReason: why,
                    workerStages: [],
                    sideQuest: true,
                  },
                  draft,
                );
              const now = yield* intentState(added.intentId);
              stored = {
                intentId: added.intentId,
                status: (now?.status ?? "proposed") as IntentStatus,
                existing: false,
                rejectionReason: null,
                question: input.question,
                nodes: added.nodes ?? [],
              };
            }
            yield* sql`INSERT INTO command_receipts (
                key, caller_scope, operation, operation_id, request_hash, result,
                created_at
              ) VALUES (
                ${key}, ${planner.callerScope}, 'propose_intent', ${input.operationId},
                ${requestHash}, ${JSON.stringify(stored)}, ${createdAt}
              )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            return {
              ...stored,
              replayed: false,
              ...(yield* budgetNow),
            } satisfies ProposeIntentResult;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            SqlError.isSqlError(error)
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  const selectGoalById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: GoalRow,
    execute: (goalId) =>
      sql.unsafe(`${goalSelect} WHERE goals.id = ?`, [goalId]),
  });

  const selectGoals = SqlSchema.findAll({
    Request: Schema.Void,
    Result: GoalRow,
    execute: () =>
      sql.unsafe(`${goalSelect} ORDER BY goals.created_at DESC, goals.id`, []),
  });

  /**
   * Creates one goal, on purpose and as a recorded act.
   *
   * Before this a goal was a row `seedAttempt` minted as a side effect of starting a run:
   * no operation identity, no event, nothing to say who wanted it. This is the same
   * discipline `addIntent` has, applied to the node above it — and it is copied in
   * discipline rather than in text, so each rule below is here because a goal needs it:
   *
   * 1. **The receipt is read before anything else.** A retry must answer from what was
   *    committed, not from whatever the world looks like now; after the first call the
   *    goal exists, and a check for "does this goal already exist" that ran first would
   *    refuse the very retry it should replay.
   * 2. **The same operation id with different input is a `conflict`, and nothing is
   *    written.** The request hash covers the host's scope and target as well as the
   *    payload, so a retry from another scope is a different request.
   * 3. **`host.targetId` is the target, and the payload does not get a say.** The input
   *    has no target field at all: a goal belongs to the file's target by construction,
   *    and a caller that could name another one would be one typo from writing evidence
   *    into the wrong engagement.
   * 4. **A goal id is never reused.** An existing goal under that id is refused as
   *    `invalid` with a sentence pointing at the operation id, which is what a retry
   *    needs and the goal id is not.
   *
   * The goal row, the receipt and the `goal.added` event commit in one transaction, so
   * the log can never say a goal was created that is not there, nor the reverse. There
   * is no outbox request: opening a goal obliges nothing outside this database, and a
   * mutation that wrote one anyway would make the outbox look more exercised than it is.
   *
   * It is `running` from the first instant. There is no draft state to leave, and no
   * second call that makes it real.
   */
  const openGoal = Effect.fn("ObservationStore.openGoal")(function* (
    host: HostContext,
    input: OpenGoalInput,
  ) {
    const createdAt = yield* Clock.currentTimeMillis;
    const key = `${host.callerScope}:open_goal:${input.operationId}`;
    const requestHash = hashRequest(
      { callerScope: host.callerScope, targetId: host.targetId },
      input,
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          if (Option.isSome(existing)) {
            const receipt = existing.value;
            if (receipt.request_hash !== requestHash) {
              return yield* new MutationError({
                reason: "conflict",
                detail: `operation ${input.operationId} was already used with different input`,
              });
            }
            const original = yield* replayResult(
              key,
              OpenGoalResult,
              receipt.result,
            );
            return { ...original, replayed: true };
          }

          const clash = yield* findGoal(input.goalId).pipe(
            Effect.mapError(lift("goals", input.goalId)),
          );
          if (Option.isSome(clash)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `goal ${input.goalId} already exists; a goal id is never reused, and a retry of this command needs the operation id, not the goal id`,
            });
          }

          // Copied, never linked: the target's defaults (or the built-in record) as they
          // stand inside this transaction, stamped as the goal's origin and baseline.
          const copied = yield* settingsOperations
            .resolveForNewGoal(
              host.targetId,
              input.settingsFrom ?? "defaults",
              createdAt,
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "SettingsRowError"
                  ? new StoredRowError({
                      table: error.table,
                      rowId: error.rowId,
                      detail: error.detail,
                      cause: error,
                    })
                  : error,
              ),
            );

          // Paused, never started (bug-forge 5): no planner round and no attempt until the
          // operator starts it, whose first Resume reads Start (`started_at` is null).
          // The definition (round goaldef): ends on a finding unless said otherwise, and a
          // blank criterion is none.
          const endsOnFinding = input.endsOnFinding ?? true;
          const positiveCriterion = criterionOrNull(input.positiveCriterion);
          const negativeCriterion = criterionOrNull(input.negativeCriterion);
          yield* sql`INSERT INTO goals (
              id, target_id, title, status, created_at,
              settings, settings_origin, settings_baseline, settings_version,
              ends_on_finding, positive_criterion, negative_criterion
            ) VALUES (
              ${input.goalId}, ${host.targetId}, ${input.title},
              'paused', ${createdAt},
              ${copied.settings}, ${copied.origin}, ${copied.settings}, 1,
              ${endsOnFinding ? 1 : 0}, ${positiveCriterion}, ${negativeCriterion}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          const result: OpenGoalResult = {
            goalId: input.goalId,
            replayed: false,
          };

          yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${host.callerScope}, 'open_goal', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${createdAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          // Intent and attempt are null because a host-originated goal has neither: an
          // honest absence, not a gap. The caller scope is the host's own.
          yield* appendEvent({
            kind: "goal.added",
            targetId: host.targetId,
            callerScope: host.callerScope,
            intentId: null,
            attemptId: null,
            operation: "open_goal",
            operationId: input.operationId,
            subjectId: input.goalId,
            payload: {
              goalId: input.goalId,
              title: input.title,
              settingsFrom: input.settingsFrom ?? "defaults",
              endsOnFinding,
              positiveCriterion,
              negativeCriterion,
            },
            recordedAt: createdAt,
          });

          return result;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Ends one goal, once, and records who did it and why.
   *
   * Receipt discipline is {@link openGoal}'s, in the same order. The refusals are then
   * three, none of which writes anything, and each names what it found so the sentence
   * can be shown to an operator as written:
   *
   * - **No such goal** — `invalid`, naming the id.
   * - **A goal from another target** — `invalid`, saying so. The goal's own `target_id`
   *   is compared with `host.targetId`; the payload has no target to trust.
   * - **A goal already ended** — `conflict`, naming its current status and who ended it.
   *   Ending is a one-way door: the first ending is the record of what was concluded, and
   *   a second call that overwrote it would erase that. Someone who wants a different
   *   conclusion wants a new goal. This is a refusal and not a replay because the replay
   *   case is already handled above — an exact retry of the *same* operation finds its
   *   receipt first and answers with the original ending.
   *
   * **What ending does not do is stop anything.** It records that the goal is over, which
   * is what a dispatcher will check before it starts new work under the goal and what the
   * planner's wake-ups will check before they begin another round. It does not interrupt
   * an attempt that is running (the spec's decision 8): that work was started by an
   * operator who may want its result, and the way to stop an attempt is the stop control,
   * not a goal changing state under it. There is nothing here to cancel, and no code in
   * this function reaches for the supervisor.
   *
   * The `UPDATE` carries `AND status IN ('running', 'paused')` and is checked through
   * `RETURNING`. Inside this transaction the read above already established the goal is open, so
   * the guard cannot normally fail; it is there so that if a second writer ever existed,
   * the loser would refuse by name instead of overwriting the winner's ending and then
   * appending an event describing a change that did not happen.
   */
  /**
   * Starts a goal's wind-down, or escalates the one in progress (slice 6d), inside the
   * caller's transaction. A new one starts its clock now; one already running — a Pause's,
   * then End — takes the new `why` and keeps its clock, so ending never buys the agents more
   * time. The round that recorded the goal Met is kept as the one not asked.
   */
  const startWindDownWithin = (
    goalId: string,
    now: number,
    input: {
      readonly why: "paused" | "ended" | "completed";
      readonly roundId: string | null;
    },
  ) =>
    sql`UPDATE goals SET
          wind_down_started_at = CASE
            WHEN wind_down_started_at IS NULL OR wind_down_finished_at IS NOT NULL
              THEN ${now} ELSE wind_down_started_at END,
          wind_down_round_id = CASE
            WHEN wind_down_started_at IS NULL OR wind_down_finished_at IS NOT NULL
              THEN ${input.roundId}
            ELSE COALESCE(${input.roundId}, wind_down_round_id) END,
          wind_down_why = ${input.why},
          wind_down_finished_at = NULL
        WHERE id = ${goalId}`.pipe(
      Effect.asVoid,
      Effect.mapError(asDatabaseError("transaction")),
    );

  /**
   * Ending a goal, as the body of a transaction somebody else may already have opened.
   *
   * Extracted for one caller: {@link recordRoundDisposition}, where a planner's
   * `objective_met` has to end the goal **in the same transaction** that records the
   * disposition. Two transactions would leave a window in which a round has concluded
   * `objective_met` and the goal is still `active`, and a failure in the second would make
   * that window permanent — a durable claim that the objective was met beside a goal still
   * taking new work.
   *
   * Same arrangement and same reason as {@link addIntentWithin}: one implementation of the
   * receipt semantics, the status guard and the `goal.ended` event, reachable from two
   * entry points.
   */
  const endGoalWithin = (
    host: HostContext,
    input: EndGoalInput,
    endedAt: number,
  ) => {
    const key = `${host.callerScope}:end_goal:${input.operationId}`;
    const requestHash = hashRequest(
      { callerScope: host.callerScope, targetId: host.targetId },
      input,
    );
    return Effect.gen(function* () {
      const existing = yield* findReceipt(key).pipe(
        Effect.mapError(lift("command_receipts", key)),
      );
      if (Option.isSome(existing)) {
        const receipt = existing.value;
        if (receipt.request_hash !== requestHash) {
          return yield* new MutationError({
            reason: "conflict",
            detail: `operation ${input.operationId} was already used with different input`,
          });
        }
        const original = yield* replayResult(
          key,
          EndGoalResult,
          receipt.result,
        );
        return { ...original, replayed: true };
      }

      const found = yield* selectGoalById(input.goalId).pipe(
        Effect.mapError(lift("goals", input.goalId)),
      );
      if (Option.isNone(found)) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `no goal ${input.goalId} exists in this target`,
        });
      }
      const goal = found.value;
      if (goal.target_id !== host.targetId) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `goal ${input.goalId} belongs to target ${goal.target_id}, not ${host.targetId}`,
        });
      }
      if (!goalIsOpen(goal.status)) {
        return yield* new MutationError({
          reason: "conflict",
          detail: `goal ${input.goalId} is already ${goal.status}, ended by ${goal.ended_by ?? "an unrecorded party"}; an ended goal is not ended again, and a different conclusion is a new goal`,
        });
      }

      const updated = yield* sql<{ id: string }>`UPDATE goals
            SET status = ${input.status}, ended_at = ${endedAt},
                ended_by = ${input.endedBy}, end_reason = ${input.reason},
                ended_round_id = ${input.roundId ?? null},
                end_basis = ${input.basis === undefined ? null : JSON.stringify(input.basis)}
            WHERE id = ${input.goalId} AND status IN ('running', 'paused')
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
      if (updated.length === 0) {
        return yield* new MutationError({
          reason: "conflict",
          detail: `goal ${input.goalId} was ended by another call before this one could be recorded`,
        });
      }
      // What the goal leaves undecided, closed with it (ST3c, items 7 and 16): a note still
      // waiting will be taken by no round, and a proposal its butler never judged would
      // otherwise wait for a butler that never comes — both said so, both visible.
      const closedNotes = yield* sql<{ id: string }>`UPDATE planner_notes
            SET state = 'goal_ended', resolved_at = ${endedAt},
                outcome_reason = ${GOAL_ENDED_NOTE_REASON}
            WHERE goal_id = ${input.goalId} AND state = 'waiting'
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
      const handedOn = yield* sql<{ id: string }>`UPDATE constraints
            SET status = 'operator_review', remark = ${GOAL_ENDED_PROPOSAL_REMARK},
                sent_by = 'goal_end'
            WHERE goal_id = ${input.goalId} AND status = 'pending'
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
      // The wind-down (slice 6d), in the same transaction: what runs is asked to wrap up.
      // Ending during a pause's wind-down escalates it and keeps its clock.
      yield* startWindDownWithin(input.goalId, endedAt, {
        why: input.status === "ended" ? "ended" : "completed",
        roundId: input.endedBy === "planner" ? (input.roundId ?? null) : null,
      });

      const result: EndGoalResult = {
        goalId: input.goalId,
        status: input.status,
        endedBy: input.endedBy,
        endedAt,
        replayed: false,
      };

      yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${host.callerScope}, 'end_goal', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${endedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

      yield* appendEvent({
        kind: "goal.ended",
        targetId: host.targetId,
        callerScope: host.callerScope,
        intentId: null,
        attemptId: null,
        operation: "end_goal",
        operationId: input.operationId,
        subjectId: input.goalId,
        payload: {
          goalId: input.goalId,
          status: input.status,
          endedBy: input.endedBy,
          reason: input.reason,
          roundId: input.roundId ?? null,
          ...(input.basis === undefined ? {} : { basis: input.basis }),
          notesClosed: closedNotes.map((row) => row.id),
          proposalsToOperator: handedOn.map((row) => row.id),
        },
        recordedAt: endedAt,
      });

      return result;
    });
  };

  /** Ends a goal once, recording who and why. Records state only: it interrupts nothing. */
  const endGoal = Effect.fn("ObservationStore.endGoal")(function* (
    host: HostContext,
    input: EndGoalInput,
  ) {
    const endedAt = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(endGoalWithin(host, input, endedAt))
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Saves an edit of a goal's definition, by its goal agent (round goaldef; UAT item 7):
   * the title, both ending criteria and "Ends on a finding". A field the edit leaves out is
   * left as it is; a criterion given blank is cleared.
   *
   * **No event, no receipt and no version**, by the operator's decision: there is no record
   * of who edited or of what it said before, and the planner is told nothing — its next
   * round is simply briefed from the goal as it now reads. An ended goal is refused
   * (`stale`), like every other write of its agent: its definition is part of the record of
   * what was concluded.
   */
  const editGoal = Effect.fn("ObservationStore.editGoal")(function* (
    caller: CallerContext,
    edit: GoalEdit,
  ) {
    const agent = yield* goalCallerOrFail(caller, "edit the goal");
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* checkGoalAuthority(agent);
          const title = edit.title?.trim();
          if (title === "") {
            return yield* new MutationError({
              reason: "invalid",
              detail:
                "a goal needs its title: nothing was saved. Leave title out to keep it as it is",
            });
          }
          const positive = edit.positiveCriterion;
          const negative = edit.negativeCriterion;
          const updated = yield* sql<{ id: string }>`UPDATE goals SET
                title = CASE WHEN ${title === undefined ? 0 : 1} = 1
                  THEN ${title ?? ""} ELSE title END,
                ends_on_finding = CASE WHEN ${edit.endsOnFinding === undefined ? 0 : 1} = 1
                  THEN ${edit.endsOnFinding === false ? 0 : 1} ELSE ends_on_finding END,
                positive_criterion = CASE WHEN ${positive === undefined ? 0 : 1} = 1
                  THEN ${criterionOrNull(positive)} ELSE positive_criterion END,
                negative_criterion = CASE WHEN ${negative === undefined ? 0 : 1} = 1
                  THEN ${criterionOrNull(negative)} ELSE negative_criterion END
              WHERE id = ${agent.goalId} AND status IN ('running', 'paused')
              RETURNING id`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const saved = yield* selectGoalById(agent.goalId).pipe(
            Effect.mapError(lift("goals", agent.goalId)),
          );
          if (updated.length === 0 || Option.isNone(saved)) {
            return yield* new MutationError({
              reason: "stale",
              detail: `goal ${agent.goalId} ended while it was being edited; nothing was saved`,
            });
          }
          return toStoredGoal(saved.value);
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Pauses a running goal, or resumes a paused one, and logs it on the target.
   *
   * **What paused means this slice:** no new planner round opens under the goal
   * ({@link openRound} refuses one) and no new attempt claims one of its intents
   * ({@link claimIntent} refuses it). Nothing running is stopped.
   *
   * {@link changeGoalPausedWithin} is the one place the status changes, for the operator's
   * Pause and Resume and for a pause an agent that plans the goal recorded ({@link
   * settleRound}): it starts the wind-down in the same transaction, and keeps in
   * `goal_pauses` who paused the goal and why.
   *
   * Idempotent: pausing a paused goal, or resuming a running one, writes nothing and answers
   * `changed: false`. An ended goal is refused `conflict`, naming its status.
   *
   * **Start is the first resume** (bug-forge 5): a goal is created paused with no
   * `started_at`, and the first change of status records it — a resume starts the goal, and
   * a pause can only follow a run. The event says which (`first`), so the log reads "Goal
   * started" rather than "resumed" for a goal that had never run.
   */
  const changeGoalPausedWithin = Effect.fnUntraced(function* (
    host: HostContext,
    goalId: string,
    /** Who pauses it; null resumes it, which is the operator's alone. */
    pausedBy: PausedBy | null,
    now: number,
  ) {
    const goal = yield* goalAuthorityRow(goalId).pipe(
      Effect.mapError(lift("goals", goalId)),
    );
    if (Option.isNone(goal) || goal.value.target_id !== host.targetId) {
      return yield* new MutationError({
        reason: "invalid",
        detail: `no goal ${goalId} exists in target ${host.targetId}`,
      });
    }
    const paused = pausedBy !== null;
    const status = goal.value.status;
    if (!goalIsOpen(status)) {
      return yield* new MutationError({
        reason: "conflict",
        detail: `goal ${goalId} has ended (${status}), so it can be neither paused nor resumed`,
      });
    }
    const next = paused ? "paused" : "running";
    if (status === next) return { changed: false, first: false };
    const first = !paused && goal.value.started_at === null;
    const updated = yield* sql<{ id: string }>`UPDATE goals
        SET status = ${next}, status_changed_at = ${now},
            started_at = COALESCE(started_at, ${now})
        WHERE id = ${goalId} AND status = ${status}
        RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
    if (updated.length === 0) {
      return yield* new MutationError({
        reason: "conflict",
        detail: `goal ${goalId} changed while it was being ${paused ? "paused" : "resumed"}; nothing was changed`,
      });
    }
    // Pausing starts the wind-down (slice 6d) in the same transaction: what runs is asked
    // to wrap up. A pause while an earlier wind-down still runs keeps its clock.
    if (pausedBy !== null) {
      yield* startWindDownWithin(goalId, now, { why: "paused", roundId: null });
      yield* goalPauseOperations.recordPause(
        goalId,
        host.targetId,
        pausedBy,
        now,
      );
    } else yield* goalPauseOperations.recordResume(goalId, now);
    yield* appendEvent({
      kind: paused ? "goal.paused" : "goal.resumed",
      targetId: host.targetId,
      callerScope: host.callerScope,
      intentId: null,
      attemptId: null,
      operation: paused ? "pause_goal" : "resume_goal",
      operationId: null,
      subjectId: goalId,
      payload: {
        goalId,
        from: status,
        to: next,
        first,
        ...(pausedBy?._tag === "bit"
          ? { by: "bit", roundId: pausedBy.roundId, reason: pausedBy.reason }
          : {}),
        ...(pausedBy?._tag === "planner"
          ? {
              by: pausedBy.agent,
              roundId: pausedBy.roundId,
              reason: pausedBy.reason,
              ...(pausedBy.constraintId === null
                ? {}
                : { constraintId: pausedBy.constraintId }),
            }
          : {}),
      },
      recordedAt: now,
    });
    return { changed: true, first };
  });

  const setGoalPaused = Effect.fn("ObservationStore.setGoalPaused")(function* (
    host: HostContext,
    goalId: string,
    paused: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        changeGoalPausedWithin(
          host,
          goalId,
          paused ? { _tag: "operator" } : null,
          now,
        ),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Every goal in this file, newest first, with the counts that hang under each.
   *
   * "This target's goals" is true by construction: a target's goals live in that target's
   * own `hunt.sqlite` and nowhere else, which is what the per-target file is for. The
   * rows still carry `target_id`, and the browser API checks it against the target it
   * opened rather than trusting the file — a misfiled row is then a missing goal, not
   * another engagement's objective on this one's screen.
   *
   * Read-only and transaction-free, like {@link counts}: it takes no write lock, so a
   * list refresh cannot be the thing that blocks a worker mid-write.
   */
  const goals = Effect.fn("ObservationStore.goals")(function* () {
    const rows = yield* selectGoals().pipe(Effect.mapError(lift("goals", "*")));
    return rows.map(toStoredGoal);
  });

  /** One goal by id, or `undefined`. Which target it belongs to is on the result. */
  const loadGoal = Effect.fn("ObservationStore.loadGoal")(function* (
    goalId: string,
  ) {
    const row = yield* selectGoalById(goalId).pipe(
      Effect.mapError(lift("goals", goalId)),
    );
    return Option.match(row, {
      onNone: () => undefined,
      onSome: toStoredGoal,
    });
  });

  const selectIntentById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IntentRowSchema,
    execute: (intentId) =>
      sql.unsafe(`${intentSelect} WHERE intents.id = ?`, [intentId]),
  });

  const selectIntentsOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: IntentRowSchema,
    execute: (goalId) =>
      sql.unsafe(
        `${intentSelect} WHERE intents.goal_id = ? ORDER BY intents.created_at, intents.id`,
        [goalId],
      ),
  });

  const selectAnchorsOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: IntentAnchorRow,
    execute: (goalId) =>
      sql`SELECT intent_anchors.intent_id AS intent_id,
            intent_anchors.observation_id AS observation_id
          FROM intent_anchors
          INNER JOIN intents ON intents.id = intent_anchors.intent_id
          WHERE intents.goal_id = ${goalId}
          ORDER BY intent_anchors.intent_id, intent_anchors.position`,
  });

  /**
   * Every intent under one goal, oldest first, each with its anchors and attempt count.
   *
   * Oldest first because an intent list reads as a queue of directions in the order they
   * were raised, where a goal list reads as a feed. Two statements (intents, then their
   * anchors) rather than a join, because a join across anchors multiplies each intent by
   * its anchor count and the grouping back is the thing that goes wrong. Read-only and
   * transaction-free, like {@link goals}.
   */
  const intentsForGoal = Effect.fn("ObservationStore.intentsForGoal")(
    function* (goalId: string) {
      const rows = yield* selectIntentsOfGoal(goalId).pipe(
        Effect.mapError(lift("intents", `goal:${goalId}`)),
      );
      const anchorRows = yield* selectAnchorsOfGoal(goalId).pipe(
        Effect.mapError(lift("intent_anchors", `goal:${goalId}`)),
      );
      const anchors = new Map<string, string[]>();
      for (const anchor of anchorRows) {
        const held = anchors.get(anchor.intent_id);
        if (held === undefined)
          anchors.set(anchor.intent_id, [anchor.observation_id]);
        else held.push(anchor.observation_id);
      }
      return rows.map((row) => toStoredIntent(row, anchors.get(row.id) ?? []));
    },
  );

  /** One intent by id, or `undefined`. Which target and goal it belongs to are on it. */
  const intent = Effect.fn("ObservationStore.intent")(function* (
    intentId: string,
  ) {
    const row = yield* selectIntentById(intentId).pipe(
      Effect.mapError(lift("intents", intentId)),
    );
    if (Option.isNone(row)) return undefined;
    const anchors = yield* anchorsForIntent(intentId);
    return toStoredIntent(row.value, anchors);
  });

  const selectClaimState = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      target_id: Schema.String,
      goal_id: Schema.String,
      status: Schema.String,
      claimed_by_attempt_id: Schema.NullOr(Schema.String),
      goal_status: Schema.String,
      // Its holder is parked on a report (findings loop F6c): settled, and waiting.
      holder_parked: Schema.Finite,
    }),
    execute: (intentId) =>
      sql`SELECT intents.target_id AS target_id, intents.goal_id AS goal_id,
            intents.status AS status,
            intents.claimed_by_attempt_id AS claimed_by_attempt_id,
            goals.status AS goal_status,
            ${sql.literal(INTENT_WORKER_PARKED_SQL)} AS holder_parked
          FROM intents INNER JOIN goals ON goals.id = intents.goal_id
          WHERE intents.id = ${intentId}`,
  });

  const selectClaimed = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({
      goal_description: Schema.String,
    }),
    execute: (goalId) =>
      sql`SELECT title AS goal_description FROM goals WHERE id = ${goalId}`,
  });

  /**
   * Takes an intent for one attempt, or refuses by name. **The take is one statement.**
   *
   * `UPDATE intents SET status = 'claimed', claimed_by_attempt_id = ? WHERE id = ? AND
   * status = 'open' …` is the whole claim, and a zero-row result is the refusal. There is
   * no read-then-write: two requests that both saw the intent `open` would both write, and
   * the second would silently take what the first holds. Under the single write lock the
   * statements serialise, the first matches, the second finds `status = 'claimed'` and
   * matches nothing — which is what the concurrency test asserts with two claims racing.
   *
   * The same statement carries the other two things that make an intent claimable: it
   * belongs to the caller's target (`host.targetId`, never a payload's), and its goal is
   * still `active`. Ending a goal blocks new dispatch (the spec's decision 8), and putting
   * that in the claim rather than in a check before it means a goal ended a millisecond ago
   * cannot be dispatched under by a request that read it as active.
   *
   * **The diagnosis is read after the refusal and only names it.** Once the statement has
   * matched nothing the store reads why — missing, another target's, not open (naming the
   * holder), or a goal that has ended — and that read decides no write. If it finds the
   * intent claimable after all, the state moved between the two statements, and the answer
   * is a `not_open` that says so rather than a retry here.
   *
   * No receipt and no event: a claim is not an operator command to be replayed, it is a
   * lock taken for a run that has not started, and it is followed by the `attempt.started`
   * event for the run it was taken for. A claim whose run never starts is released and
   * leaves no trace in the log, which is correct: nothing happened.
   *
   * The attempt id is the caller's and is not required to exist yet. The claim is taken
   * *before* the attempt row is written, so that a run refused for any later reason leaves
   * no attempt behind to settle; for that reason `claimed_by_attempt_id` is not a foreign
   * key.
   */
  const claimIntent = Effect.fn("ObservationStore.claimIntent")(function* (
    host: HostContext,
    intentId: string,
    attemptId: string,
    mode: ClaimMode = { _tag: "new_run", index: 0 },
  ) {
    const next = mode.index + 1;
    const taken = yield* (
      mode._tag === "handover"
        ? // The chain moving on: the claim passes from the settled attempt to the next one
          // without the intent ever being open in between, so nothing else can start it.
          sql<{ goal_id: string; chain_run: number }>`UPDATE intents
            SET claimed_by_attempt_id = ${attemptId}, chain_next = ${next}
            WHERE id = ${intentId} AND status = 'claimed'
              AND target_id = ${host.targetId}
              AND claimed_by_attempt_id = ${mode.from}
              AND NOT EXISTS (SELECT 1 FROM attempts
                               WHERE attempts.id = ${mode.from}
                                 AND attempts.status = 'running')
              AND goal_id IN (SELECT id FROM goals WHERE status = 'running')
            RETURNING goal_id, chain_run`
        : mode._tag === "continue"
          ? sql<{ goal_id: string; chain_run: number }>`UPDATE intents
            SET status = 'claimed', claimed_by_attempt_id = ${attemptId},
                chain_next = ${next}, chain_run = MAX(chain_run, 1)
            WHERE id = ${intentId} AND status = 'open' AND target_id = ${host.targetId}
              AND goal_id IN (SELECT id FROM goals WHERE status = 'running')
            RETURNING goal_id, chain_run`
          : sql<{ goal_id: string; chain_run: number }>`UPDATE intents
            SET status = 'claimed', claimed_by_attempt_id = ${attemptId},
                chain_next = ${next}, chain_run = chain_run + 1
            WHERE id = ${intentId} AND status = 'open' AND target_id = ${host.targetId}
              AND goal_id IN (SELECT id FROM goals WHERE status = 'running')
            RETURNING goal_id, chain_run`
    ).pipe(Effect.mapError(asDatabaseError("query")));

    if (taken.length === 0) {
      const state = yield* selectClaimState(intentId).pipe(
        Effect.mapError(lift("intents", intentId)),
      );
      if (Option.isNone(state)) {
        return yield* new ClaimRefused({
          reason: "no_such_intent",
          intentId,
          heldBy: null,
          detail: `no intent ${intentId} exists`,
        });
      }
      const found = state.value;
      if (found.target_id !== host.targetId) {
        return yield* new ClaimRefused({
          reason: "other_target",
          intentId,
          heldBy: null,
          detail: `intent ${intentId} belongs to target ${found.target_id}, not ${host.targetId}`,
        });
      }
      if (
        mode._tag === "handover"
          ? found.status !== "claimed" ||
            found.claimed_by_attempt_id !== mode.from
          : found.status !== "open"
      ) {
        const heldBy =
          found.status === "claimed" ? found.claimed_by_attempt_id : null;
        const why =
          mode._tag === "handover" && found.status === "claimed"
            ? `its chain is held by attempt ${found.claimed_by_attempt_id ?? "(unrecorded)"}, not ${mode.from}`
            : found.status === "claimed"
              ? found.holder_parked === 1
                ? parkedClaimWords(
                    found.claimed_by_attempt_id ?? "(unrecorded)",
                  )
                : `it is claimed by attempt ${found.claimed_by_attempt_id ?? "(unrecorded)"}; wait for its chain to end, or stop that attempt, and then run this intent`
              : found.status.startsWith("completed_")
                ? "it is completed; Reopen it to run it again, its earlier attempts and outcome kept"
                : found.status === "rejected"
                  ? "it was rejected, and a rejected intent is not run until it is reopened"
                  : found.status === "proposed"
                    ? "it is only proposed, and a proposal is not run until it is approved"
                    : found.status === "closed_by_planner"
                      ? "a planner round closed it; Reopen it to run it"
                      : `its status is ${found.status}`;
        return yield* new ClaimRefused({
          reason: "not_open",
          intentId,
          heldBy,
          detail: `intent ${intentId} cannot be claimed: ${why}`,
        });
      }
      if (found.goal_status !== "running") {
        return yield* new ClaimRefused({
          reason: "goal_not_active",
          intentId,
          heldBy: null,
          detail:
            found.goal_status === "paused"
              ? `intent ${intentId} is open but its goal ${found.goal_id} is paused; a paused goal starts no new attempts until it is resumed`
              : `intent ${intentId} is open but its goal ${found.goal_id} is ${found.goal_status}; ending a goal blocks new dispatch under it, and a different conclusion is a new goal`,
        });
      }
      // Open, ours and under an active goal, yet the statement matched nothing: the row
      // changed between the two. Said as it is rather than guessed at.
      return yield* new ClaimRefused({
        reason: "not_open",
        intentId,
        heldBy: null,
        detail: `intent ${intentId} changed while it was being claimed; nothing was claimed, and it can be tried again`,
      });
    }

    const goalId = taken[0]!.goal_id;
    const chainRun = taken[0]!.chain_run;
    const claimed = yield* selectIntentById(intentId).pipe(
      Effect.mapError(lift("intents", intentId)),
    );
    const goal = yield* selectClaimed(goalId).pipe(
      Effect.mapError(lift("goals", goalId)),
    );
    if (Option.isNone(claimed)) {
      // Unreachable: the row was just updated. Reported as corruption, not swallowed.
      return yield* new StoredRowError({
        table: "intents",
        rowId: intentId,
        detail: "the intent was claimed and could not be read back",
        cause: undefined,
      });
    }
    const stored = toStoredIntent(claimed.value, []);
    return {
      intentId,
      goalId,
      goal: goal.goal_description,
      question: stored.question,
      suggestion: stored.suggestion,
      claimedByAttemptId: attemptId,
      chainRun,
      earlierAttempts: stored.attemptCount,
    } satisfies ClaimResult;
  });

  /**
   * Gives an intent back without an attempt having settled: the path a refused run takes.
   *
   * `settledStatus` is the same vocabulary {@link settleAttempt} uses and runs through the
   * same rule, so a release with anything but `succeeded` returns the intent to `open`. A
   * run that never started passes a non-`succeeded` word and the claim goes back; this is
   * not a way to mark an intent answered, because answering needs an attempt that
   * succeeded *and* an observation, and a refused run has neither.
   *
   * `heldBy`, when given, restricts the release to a claim that attempt still holds. The
   * supervisor always passes it: a cleanup that fires after another run took the intent
   * must not free that run's claim. Releasing an intent nobody claims changes nothing and
   * is not an error.
   */
  const releaseIntent = Effect.fn("ObservationStore.releaseIntent")(function* (
    intentId: string,
    settledStatus: string,
    heldBy?: string,
  ) {
    yield* releaseClaim(intentId, settledStatus, heldBy ?? null);
  });

  const selectOrphanedClaims = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      id: Schema.String,
      goal_id: Schema.String,
      target_id: Schema.String,
      claimed_by_attempt_id: Schema.String,
      attempt_status: Schema.NullOr(Schema.String),
    }),
    execute: () =>
      sql`SELECT intents.id AS id, intents.goal_id AS goal_id,
            intents.target_id AS target_id,
            intents.claimed_by_attempt_id AS claimed_by_attempt_id,
            attempts.status AS attempt_status
          FROM intents
          LEFT JOIN attempts ON attempts.id = intents.claimed_by_attempt_id
          WHERE intents.status = 'claimed'
            AND intents.claimed_by_attempt_id IS NOT NULL
            AND (attempts.id IS NULL
                 OR (attempts.status <> 'running' AND attempts.chain_run IS NULL))
          ORDER BY intents.id`,
  });

  /**
   * Gives back every claim whose attempt is not running and will not be: the startup
   * sweep's half of the intent lifecycle.
   *
   * A claim is released by the settlement of the attempt that holds it, in the same
   * transaction. That covers every ending but one: a process that dies **between taking the
   * claim and writing the attempt row** leaves an intent `claimed` by an attempt that does
   * not exist. Nothing else would ever see it — the attempt sweep enumerates `attempts` —
   * and it could be neither run (`claimIntent` refuses `not_open`) nor abandoned (the
   * refusal advises stopping an attempt that is not there). This finds it by the claim
   * instead.
   *
   * It also gives back a claim whose attempt exists and has already left `running`
   * (including `uncertain`, whose authority is revoked). Settlement releases in its own
   * transaction so this should not occur; if it does, nothing is working the intent either.
   * A `running` attempt is never touched here: that is the attempt sweep's, which asks the
   * harness before it concludes anything.
   *
   * **The outcome is `open`, never `answered`.** Nothing ran under a claim with no attempt,
   * so nothing is known, and for a settled one the settlement already made its decision.
   * This reconciles a lock; it does not invent a result, and it never reads observations.
   *
   * Each release is its own `intent.released` event, written in the same transaction as the
   * `UPDATE`, because it is a state change with no `attempt.settled` behind it to say so. The
   * event names the attempt the claim pointed at and what that attempt was, so an operator
   * reading the log can tell a crash from a stale row.
   *
   * **When it may run, and what that depends on.** Only at startup, before this process
   * runs anything. A claim a live `start` has taken and not yet written an attempt for is
   * `claimed` with no attempt row, which is exactly the shape of an orphan, and this query
   * cannot tell the two apart. What keeps them apart is ordering in the caller:
   * `RunSupervisor.start` waits for the worker endpoints *before* it claims, and `main.ts`
   * runs this and only then publishes them, so no start in this process can have a claim
   * while this runs. That is a guarantee of that ordering and of there being one process
   * writing the file; calling this anywhere else, or publishing the endpoints before it,
   * can return a live run's claim to `open` from under it.
   */
  const releaseOrphanedClaims = Effect.fn(
    "ObservationStore.releaseOrphanedClaims",
  )(function* () {
    const at = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const found = yield* selectOrphanedClaims().pipe(
            Effect.mapError(lift("intents", "orphaned claims")),
          );
          const released: ReleasedClaim[] = [];
          for (const row of found) {
            const updated = yield* sql<{ id: string }>`UPDATE intents
              SET status = 'open', claimed_by_attempt_id = NULL
              WHERE id = ${row.id} AND status = 'claimed'
                AND claimed_by_attempt_id = ${row.claimed_by_attempt_id}
              RETURNING id`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            if (updated.length === 0) continue;
            yield* appendEvent({
              kind: "intent.released",
              targetId: row.target_id,
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "release_orphaned_claim",
              operationId: null,
              subjectId: row.id,
              payload: {
                intentId: row.id,
                goalId: row.goal_id,
                claimedByAttemptId: row.claimed_by_attempt_id,
                attemptStatus: row.attempt_status,
                releasedBy: "recovery",
              },
              recordedAt: at,
            });
            released.push({
              intentId: row.id,
              goalId: row.goal_id,
              targetId: row.target_id,
              claimedByAttemptId: row.claimed_by_attempt_id,
              attemptStatus: row.attempt_status,
            });
          }
          return released as readonly ReleasedClaim[];
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Rejects an intent, once, as the operator, recording why (goal-loop slice 5a; `abandon`
   * before it).
   *
   * Receipt discipline is {@link endGoal}'s, in the same order: the receipt first, so an
   * exact retry answers from what was committed; a reused operation id with different
   * input is a `conflict`. Then the refusals, none of which writes anything:
   *
   * - **No such intent**, and **another target's** — `invalid`.
   * - **Not rejectable** — `conflict`, naming the status. Only `proposed` and `open` can be
   *   rejected: a claimed intent has a chain running (stop its worker first), a completed one
   *   holds an outcome, and a rejected one is already rejected.
   *
   * The reason is required and stored on the intent (`rejection`), which keeps its history.
   */
  const rejectIntent = Effect.fn("ObservationStore.rejectIntent")(function* (
    host: HostContext,
    input: RejectIntentInput,
    /** The round's agent that decides it for the operator (round yolo1). */
    by?: IntentRejection["by"],
  ) {
    const at = yield* Clock.currentTimeMillis;
    const key = `${host.callerScope}:reject_intent:${input.operationId}`;
    const requestHash = hashRequest(
      { callerScope: host.callerScope, targetId: host.targetId },
      input,
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findReceipt(key).pipe(
            Effect.mapError(lift("command_receipts", key)),
          );
          if (Option.isSome(existing)) {
            const receipt = existing.value;
            if (receipt.request_hash !== requestHash) {
              return yield* new MutationError({
                reason: "conflict",
                detail: `operation ${input.operationId} was already used with different input`,
              });
            }
            const original = yield* replayResult(
              key,
              RejectIntentResult,
              receipt.result,
            );
            return { ...original, replayed: true };
          }

          const found = yield* selectIntentById(input.intentId).pipe(
            Effect.mapError(lift("intents", input.intentId)),
          );
          if (Option.isNone(found)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `no intent ${input.intentId} exists in this target`,
            });
          }
          const row = found.value;
          if (row.target_id !== host.targetId) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `intent ${input.intentId} belongs to target ${row.target_id}, not ${host.targetId}`,
            });
          }
          if (row.status !== "open" && row.status !== "proposed") {
            const why =
              row.status === "claimed"
                ? `its worker chain is running (attempt ${row.claimed_by_attempt_id ?? "(unrecorded)"}); stop that worker, and once the intent is open again it can be rejected`
                : row.status.startsWith("completed_")
                  ? "it is completed and holds an outcome, which is not retracted; Reopen it first"
                  : row.status === "closed_by_planner"
                    ? "the planner closed it; Reopen it first"
                    : "it is already rejected";
            return yield* new MutationError({
              reason: "conflict",
              detail: `intent ${input.intentId} is ${row.status} and cannot be rejected: ${why}`,
            });
          }

          // Where it was rejected from (findings loop F8b): `proposed` is a declined proposal.
          const from = row.status === "proposed" ? "proposed" : "open";
          const updated = yield* sql<{ id: string }>`UPDATE intents
            SET status = 'rejected',
                rejection = ${JSON.stringify({ reason: input.reason, at, from, ...(by === undefined ? {} : { by }) })}
            WHERE id = ${input.intentId} AND status IN ('open', 'proposed')
            RETURNING id`.pipe(Effect.mapError(asDatabaseError("transaction")));
          if (updated.length === 0) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `intent ${input.intentId} was changed by another call before it could be rejected`,
            });
          }

          const result: RejectIntentResult = {
            intentId: input.intentId,
            replayed: false,
          };
          yield* sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result,
              created_at
            ) VALUES (
              ${key}, ${host.callerScope}, 'reject_intent', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${at}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          yield* appendEvent({
            kind: "intent.rejected",
            targetId: host.targetId,
            callerScope: host.callerScope,
            intentId: null,
            attemptId: null,
            operation: "reject_intent",
            operationId: input.operationId,
            subjectId: input.intentId,
            payload: {
              intentId: input.intentId,
              goalId: row.goal_id,
              // So the log names which direction was dropped, not only its id.
              question: row.question,
              reason: input.reason,
              from,
              // A side-quest's decline (F8b fix 1, RV-L4): the live feed says so.
              ...(row.promotion !== null &&
              isSideQuest({
                promotion: Option.getOrNull(decodePromotion(row.promotion)),
              })
                ? { sideQuest: true }
                : {}),
            },
            recordedAt: at,
          });

          return result;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Records what the harness said about one running attempt, and settles it accordingly.
   *
   * The harness has already been asked by the time this runs — asking it from inside a
   * transaction would hold SQLite's single write lock across a network round trip. What
   * happens here is only the decision and the write, and all of it is one transaction so
   * that a status change, a fence bump and the recovery record commit together.
   *
   * The rules, in the order they apply:
   *
   * 1. **No terminal regression.** An attempt that is already `succeeded`, `failed` or
   *    `interrupted` is never moved. The harness's answer is still recorded, as
   *    `already_final`, because "we asked again and it said something else" is worth
   *    having.
   * 2. **`uncertain` can be refined but not reopened.** A definite answer replaces it.
   *    An answer of "still running" does not: that attempt's authority has already been
   *    revoked, so it cannot write, and replacement work belongs under a new attempt id.
   * 3. **Leaving `running` revokes authority.** The fence is bumped exactly once, at the
   *    moment the attempt stops running, so every credential minted against the old
   *    value is refused from then on — durably, across a restart.
   * 4. **Missing or unreachable means `uncertain`, never `failed`.** We do not know
   *    whether external effects occurred, and the record says so.
   *
   * What is written is keyed by the whole reconciliation state (see
   * {@link AttemptRecoveryRow}), so a repeat of the same state increments one row and a
   * pass that decided something different gets its own. The row is then read back by
   * that same key and reported, which is why the returned outcome and the persisted
   * record always agree.
   */
  const recordRecovery = Effect.fn("ObservationStore.recordRecovery")(
    function* (write: RecoveryWrite) {
      const now = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const attempt = yield* attemptOrFail(write.attemptId);
            if (attempt === undefined) {
              return {
                attemptId: write.attemptId,
                observed: write.observed,
                priorStatus: undefined,
                status: undefined,
                disposition: undefined,
                fenceBefore: 0,
                fenceAfter: 0,
                times: 0,
                observationsAtRecovery: 0,
                detail: `no attempt ${write.attemptId} exists; nothing was recorded`,
              } satisfies RecoveryOutcome;
            }

            const current = attempt.status as AttemptExecutionStatus;
            const decided = decideRecovery(current, write.proposedStatus);
            const fenceBefore = attempt.write_fence;
            const fenceAfter = decided.revokeAuthority
              ? fenceBefore + 1
              : fenceBefore;

            // Counted as information about our own store, never as grounds for the
            // disposition above: it is read after the decision for exactly that reason.
            const held = yield* countObservationsForAttempt(
              write.attemptId,
            ).pipe(Effect.mapError(lift("observations", write.attemptId)));

            // The sweep settles attempts a dead process left behind, so it is the other
            // writer of `attempt.settled` — without this an attempt whose supervisor was
            // killed would carry a `started` with no answer for the life of the log, and
            // "still running" and "the process died" would read the same. Only when the
            // status really moved out of `running`: a repeat pass over an `uncertain` row
            // that learns nothing new changes no state and must not append.
            if (decided.status !== current && decided.status !== "running") {
              yield* appendAttemptEvent({
                kind: "attempt.settled",
                targetId: attempt.target_id,
                attemptId: write.attemptId,
                operation: "record_recovery",
                payload: {
                  attemptId: write.attemptId,
                  intentId: attempt.intent_id,
                  harnessSessionId: attempt.harness_session_id,
                  status: decided.status,
                  priorStatus: current,
                  settledBy: "recovery",
                  disposition: decided.disposition,
                  observed: write.observed,
                },
                recordedAt: now,
              });
            }

            // The sweep is the other writer of a settlement, so it is the other releaser of
            // a claim: an attempt whose supervisor died would otherwise hold its intent for
            // the life of the file. Only when the status really left `running`; a repeat
            // pass, or a refinement of an `uncertain` attempt whose claim was released when
            // it first settled, matches no claimed row and changes nothing.
            if (decided.status !== current && decided.status !== "running") {
              yield* releaseClaim(
                attempt.intent_id,
                decided.status,
                write.attemptId,
              );
            }

            if (decided.status !== current) {
              yield* sql`UPDATE attempts
                  SET status = ${decided.status},
                      ended_at = COALESCE(ended_at, ${now}),
                      write_fence = ${fenceAfter},
                      recovery_disposition = ${decided.disposition},
                      recovered_at = ${now}
                  WHERE id = ${write.attemptId}`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
              // A run its goal's wind-down had asked, which the process died under (bug-forge
              // B fix 1, M1): not a wind-down that ran its course. The server stopped while it
              // wound down, and every call it had in flight is an uncertain outcome.
              // A worker that answered its wind-down with end_attempt before the server
              // stopped (bug-forge C3 fix 2, N1): its wind-down ran its course, unless a call
              // other than its end was still in flight — that one, and only it, is uncertain.
              if (current === "running" && write.windDown?.answered === true)
                yield* sql`UPDATE attempts
                    SET wind_down_end = 'answered'
                    WHERE id = ${write.attemptId} AND wind_down_at IS NOT NULL
                      AND wind_down_end IS NULL`.pipe(
                  Effect.mapError(asDatabaseError("transaction")),
                );
              else if (
                current === "running" &&
                write.windDown !== undefined &&
                !write.windDown.answered
              )
                yield* sql`UPDATE attempts
                    SET wind_down_end = 'server_stopped',
                        uncertain_call = COALESCE(uncertain_call, ${write.windDown.inFlight})
                    WHERE id = ${write.attemptId} AND wind_down_at IS NOT NULL
                      AND wind_down_end IS NULL`.pipe(
                  Effect.mapError(asDatabaseError("transaction")),
                );
              else if (current === "running")
                yield* sql`UPDATE attempts
                    SET wind_down_end = 'server_stopped',
                        uncertain_call = COALESCE(uncertain_call, wind_down_open_calls)
                    WHERE id = ${write.attemptId} AND wind_down_at IS NOT NULL
                      AND wind_down_end IS NULL`.pipe(
                  Effect.mapError(asDatabaseError("transaction")),
                );
            } else if (fenceAfter !== fenceBefore) {
              yield* sql`UPDATE attempts
                  SET write_fence = ${fenceAfter},
                      recovery_disposition = ${decided.disposition},
                      recovered_at = ${now}
                  WHERE id = ${write.attemptId}`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
            } else {
              yield* sql`UPDATE attempts
                  SET recovery_disposition = ${decided.disposition},
                      recovered_at = ${now}
                  WHERE id = ${write.attemptId}`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
            }

            const detail = `${write.detail} [${current} -> ${decided.status}, ${decided.disposition}]`;
            // Keyed by the whole reconciliation state, so the upsert can only land on a
            // row that recorded the same thing. Two passes that differ in prior status,
            // disposition or fencing are two rows.
            yield* sql`INSERT INTO attempt_recoveries (
                attempt_id, observed_status, prior_status, resulting_status,
                disposition, detail, harness_session_id, fence_before, fence_after,
                observations_at_recovery, first_reconciled_at, last_reconciled_at, times
              ) VALUES (
                ${write.attemptId}, ${write.observed}, ${current}, ${decided.status},
                ${decided.disposition}, ${detail}, ${attempt.harness_session_id},
                ${fenceBefore}, ${fenceAfter}, ${held.value}, ${now}, ${now}, 1
              )
              ON CONFLICT(attempt_id, observed_status, prior_status, resulting_status,
                          disposition, fence_before, fence_after) DO UPDATE SET
                last_reconciled_at = excluded.last_reconciled_at,
                times = attempt_recoveries.times + 1,
                detail = excluded.detail,
                observations_at_recovery = excluded.observations_at_recovery`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );

            const recorded = yield* findRecoveryRecord({
              attemptId: write.attemptId,
              observed: write.observed,
              prior: current,
              resulting: decided.status,
              disposition: decided.disposition,
              fenceBefore,
              fenceAfter,
            }).pipe(
              Effect.mapError(lift("attempt_recoveries", write.attemptId)),
            );

            return {
              attemptId: write.attemptId,
              observed: write.observed,
              priorStatus: current,
              status: decided.status,
              disposition: decided.disposition,
              // Read back from the row this pass keyed, and the fences are part of that
              // key, so what the caller is told and what the table holds are the same
              // values rather than two accounts that can drift apart on a repeat.
              fenceBefore: recorded.fence_before,
              fenceAfter: recorded.fence_after,
              times: recorded.times,
              observationsAtRecovery: held.value,
              detail,
            } satisfies RecoveryOutcome;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Opens a fresh attempt to carry on from an abandoned one.
   *
   * The new attempt has its own id, its own fence and no inherited harness session.
   * Nothing is resumed under the old identity: the old attempt keeps whatever status
   * recovery gave it, its observations keep naming it, and `replaces_attempt_id` is the
   * only link between the two.
   *
   * **One transaction, and one purpose-built `INSERT`.** Every check and the write
   * happen inside `sql.withTransaction`, and the link is a column of the inserted row
   * rather than a follow-up `UPDATE`. The arrangement this replaces read the
   * predecessor, called `seedAttempt`, and then linked the new row from outside that
   * transaction: a failure between the two left a replacement attempt with no record of
   * what it replaced, which is indistinguishable from a worker simply starting fresh.
   * It also went through `seedAttempt`'s `ON CONFLICT DO NOTHING`, so an `attemptId`
   * that already existed — another intent's attempt, or the predecessor of something
   * else — was treated as a successful seed and then relinked. It does not re-create the
   * goal or the intent either; the new row hangs off the predecessor's own `intent_id`,
   * which the foreign key then holds to.
   *
   * Four refusals, and none of them writes anything:
   *
   * - there is no such predecessor;
   * - the predecessor is still `running` — replacing a live attempt is how two workers
   *   end up believing they own the same slice;
   * - the predecessor belongs to a different target or intent than the replacement
   *   claims, so the link would assert a continuity that does not exist;
   * - the replacement's `attemptId` is already in use (including the predecessor's own
   *   id). An existing row is **never** adopted as an idempotent success: a replacement
   *   is new work and needs an identity nothing else has written under.
   */
  const openReplacementAttempt = Effect.fn(
    "ObservationStore.openReplacementAttempt",
  )(function* (input: ReplacementInput) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const replaced = yield* attemptOrFail(input.replacesAttemptId);
          if (replaced === undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `no attempt ${input.replacesAttemptId} to replace`,
            });
          }
          if (replaced.status === "running") {
            return yield* new MutationError({
              reason: "invalid",
              detail: `attempt ${input.replacesAttemptId} is still running; reconcile it before opening a replacement`,
            });
          }
          if (
            replaced.target_id !== input.targetId ||
            replaced.intent_id !== input.intentId
          ) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `attempt ${input.replacesAttemptId} belongs to target ${replaced.target_id} and intent ${replaced.intent_id}, not to target ${input.targetId} and intent ${input.intentId}; a replacement carries on the same slice or it is not a replacement`,
            });
          }
          const clash = yield* attemptOrFail(input.attemptId);
          if (clash !== undefined) {
            return yield* new MutationError({
              reason: "invalid",
              detail:
                input.attemptId === input.replacesAttemptId
                  ? `a replacement must have its own attempt id, not ${input.attemptId} again`
                  : `attempt ${input.attemptId} already exists (intent ${clash.intent_id}, status ${clash.status}); a replacement needs an unused attempt id and this one is not adopted`,
            });
          }
          // The predecessor's own intent and target, not the caller's copy of them:
          // they have just been checked to be equal, and the stored row is the one the
          // foreign key is against.
          const modelOptions = canonicalModelOptions(input.modelOptions);
          // A continuation carries the same worker on, so it takes the predecessor's place
          // in the intent's chain (goal-loop slice 5a): when it settles, the chain moves on
          // from there exactly as it would have from the predecessor — and runs as the
          // definition it did (slice 5b, fix 1).
          const replacementDefinition =
            input.definitionId ??
            replaced.definition_id ??
            definitionOfWorker(replaced.worker);
          const replacementCompaction = yield* compactionSettingsOf(
            replaced.intent_id,
          );
          yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              harness_session_id, harness_instance_id, provider_id, model_id,
              model_options, status, started_at, write_fence, replaces_attempt_id,
              chain_run, chain_index, worker, definition_id, folder, facts_revision,
              compaction_resend, compaction_handoff_after)
            VALUES (${input.attemptId}, ${replaced.intent_id}, ${replaced.target_id},
                    ${input.workerId}, ${input.harnessSessionId},
                    ${input.harnessInstanceId},
                    ${input.providerId}, ${input.modelId},
                    ${modelOptions === null ? null : JSON.stringify(modelOptions)},
                    'running', ${now}, 0,
                    ${input.replacesAttemptId},
                    ${replaced.chain_run}, ${replaced.chain_index}, ${replaced.worker},
                    ${replacementDefinition}, ${input.folder ?? null},
                    ${input.factsRevision ?? null},
                    ${replacementCompaction.resendState ? 1 : 0},
                    ${replacementCompaction.handOffAfter})`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          if (input.constraints !== undefined)
            yield* constraintOperations.writeAttemptConstraints(
              input.attemptId,
              input.constraints,
            );
          // Read back rather than assumed: the row was just inserted in this
          // transaction, and this is the fence a credential for it must carry.
          const opened = yield* attemptOrFail(input.attemptId);
          // A replacement is a new attempt and starts like any other. The predecessor is
          // named in the payload rather than left to be joined for, so a reader following
          // one slice's history does not have to know the column exists.
          yield* appendAttemptEvent({
            kind: "attempt.started",
            targetId: replaced.target_id,
            attemptId: input.attemptId,
            operation: "open_replacement_attempt",
            payload: {
              attemptId: input.attemptId,
              intentId: replaced.intent_id,
              goalId: null,
              workerId: input.workerId,
              definitionId: replacementDefinition,
              harnessInstanceId: input.harnessInstanceId,
              providerId: input.providerId,
              modelId: input.modelId,
              modelOptions,
              harnessSessionId: input.harnessSessionId,
              replacesAttemptId: input.replacesAttemptId,
            },
            recordedAt: now,
          });
          return {
            attemptId: input.attemptId,
            writeFence: opened?.write_fence ?? 0,
          } satisfies AttemptAuthority;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const selectForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: StoredObservationRow,
    execute: (intentId) =>
      sql.unsafe(
        `SELECT ${observationColumns} FROM counted_observations AS observations WHERE intent_id = ? ORDER BY sequence`,
        [intentId],
      ),
  });

  /** One observation → asset link with the asset's identity (goal port G1). */
  const ObservationAssetRow = Schema.Struct({
    observation_id: Schema.String,
    asset_id: Schema.String,
    kind: Schema.Literals(["host", "endpoint"]),
    identity: Schema.String,
    relation: Schema.Literals(["tested", "used"]),
  });

  /*
   * The links of a set of observations, by the set's owner, in the order the worker sent
   * them (`position`, 0020); a link written before that has none and reads tested first,
   * then by identity. Two statements, so neither joins `intents`
   * into an observation read that does not need it.
   */
  const selectAssetLinksForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: ObservationAssetRow,
    execute: (intentId) =>
      sql`SELECT oa.observation_id AS observation_id, oa.asset_id AS asset_id,
            a.kind AS kind, a.identity AS identity, oa.relation AS relation
          FROM observation_assets oa
          JOIN assets a ON a.id = oa.asset_id
          JOIN counted_observations o ON o.id = oa.observation_id
          WHERE o.intent_id = ${intentId}
          ORDER BY oa.observation_id, oa.position IS NULL, oa.position,
                   oa.relation, a.identity`,
  });

  const selectAssetLinksForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: ObservationAssetRow,
    execute: (goalId) =>
      sql`SELECT oa.observation_id AS observation_id, oa.asset_id AS asset_id,
            a.kind AS kind, a.identity AS identity, oa.relation AS relation
          FROM observation_assets oa
          JOIN assets a ON a.id = oa.asset_id
          JOIN counted_observations o ON o.id = oa.observation_id
          WHERE o.intent_id IN (SELECT id FROM intents WHERE goal_id = ${goalId})
          ORDER BY oa.observation_id, oa.position IS NULL, oa.position,
                   oa.relation, a.identity`,
  });

  /**
   * Puts each observation's asset links on it (goal port G1): `assets` only on one that has
   * any, so an observation recorded without links reads exactly as it did before.
   */
  const withAssetLinks = (
    observations: readonly Observation[],
    rows: readonly (typeof ObservationAssetRow.Type)[],
  ): Observation[] => {
    if (rows.length === 0) return [...observations];
    const byObservation = new Map<string, ObservationAssetLink[]>();
    for (const row of rows) {
      const list = byObservation.get(row.observation_id) ?? [];
      list.push({
        assetId: row.asset_id,
        kind: row.kind,
        identity: row.identity,
        relation: row.relation,
      });
      byObservation.set(row.observation_id, list);
    }
    return observations.map((observation) => {
      const assets = byObservation.get(observation.observationId);
      return assets === undefined ? observation : { ...observation, assets };
    });
  };

  /**
   * The harness session of each given attempt, and of every other attempt of those
   * sessions: attempt id → the attempt that **opened** its session (F5 review 2, L5). An
   * attempt that reopened a session (`continues_attempt_id`, a Resume or an unpause)
   * carries on the same worker's work, and a session is only ever reopened on its own
   * intent — so the intents' attempts are all that has to be read. What
   * {@link sessionAttempts} walks one attempt at a time inside a transaction, for a
   * read of many.
   */
  const sessionsOf = Effect.fnUntraced(function* (
    attemptIds: readonly string[],
  ) {
    const rows = yield* sql<{
      id: string;
      continues_attempt_id: string | null;
    }>`SELECT id, continues_attempt_id FROM attempts
        WHERE intent_id IN (
          SELECT intent_id FROM attempts WHERE id IN ${sql.in(attemptIds)}
        )`.pipe(Effect.mapError(asDatabaseError("query")));
    const before = new Map(
      rows.map((row) => [row.id, row.continues_attempt_id] as const),
    );
    const opener = (attemptId: string): string => {
      let root = attemptId;
      for (let hops = 0; hops < 64; hops += 1) {
        const earlier = before.get(root) ?? null;
        if (earlier === null) break;
        root = earlier;
      }
      return root;
    };
    const wanted = new Set(attemptIds.map(opener));
    return new Map(
      rows
        .map((row) => [row.id, opener(row.id)] as const)
        .filter(([, root]) => wanted.has(root)),
    );
  });

  /**
   * Puts each observation's cited requests and its triage state on it (findings loop F4):
   * `requests` only on one that cites any, `triage` only on a positive that was triaged —
   * so an observation recorded before either existed reads exactly as it did.
   */
  const withEvidence = Effect.fnUntraced(function* (
    observations: readonly Observation[],
  ) {
    if (observations.length === 0) return [...observations];
    const requests = new Map<string, StoredCitedRequest[]>();
    const triages = new Map<string, NonNullable<Observation["triage"]>>();
    const ids = observations.map((each) => each.observationId);
    // The attempts a model's refusal takes the answer from (round workerfb1).
    const refused = new Set<string>();
    // In slices: SQLite bounds how many values one statement binds.
    for (let from = 0; from < ids.length; from += 400) {
      const slice = ids.slice(from, from + 400);
      const ofRefused = yield* sql<{
        attempt_id: string;
      }>`SELECT DISTINCT attempt_id
          FROM counted_observations AS observations
          WHERE id IN ${sql.in(slice)}
            AND ${REFUSED_OBSERVATION("observations")}`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      for (const row of ofRefused) refused.add(row.attempt_id);
      const cited = yield* sql<{
        observation_id: string;
        caido_id: string;
        kind: "sent" | "referenced";
        why_not_replayed: string | null;
        identifies: string | null;
      }>`SELECT observation_id, caido_id, kind, why_not_replayed, identifies
          FROM observation_requests
          WHERE observation_id IN ${sql.in(slice)}
          ORDER BY observation_id, position`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      for (const row of cited) {
        const list = requests.get(row.observation_id) ?? [];
        list.push({
          caidoId: row.caido_id,
          kind: row.kind,
          whyNotReplayed: row.why_not_replayed,
          ...(row.identifies === null ? {} : { identifies: row.identifies }),
        });
        requests.set(row.observation_id, list);
      }
      const states = yield* sql<{
        id: string;
        observation_id: string;
        status: "valid" | "pending";
        cause: TriageCause | null;
        decided_by: "triager" | "operator" | null;
      }>`SELECT id, observation_id, status, cause, decided_by
          FROM observation_triage
          WHERE observation_id IN ${sql.in(slice)}
            AND subject = 'observation'
            AND status IN ('valid', 'pending')`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      for (const row of states)
        triages.set(row.observation_id, {
          triageId: row.id,
          status: row.status,
          cause: row.cause,
          decidedBy: row.decided_by,
        });
      /*
       * Contested by its attempt's result check (F5 review 1, L8 / M3): for each triaged
       * positive that cites a request, the newest **settled** check of the result its
       * worker ended with, over a request it cites. Dismissed: the two triage points
       * disagree on the same evidence, and the observation says so. Valid: they agree.
       *
       * "Its worker" is its **harness session** (F5 review 2, L5): the attempt that
       * recorded it and every attempt that reopened the same session. The guard, the
       * *markers absent* gate and the dismissal count already follow the session; while
       * the mark followed the attempt, a pause left the earlier attempt's observation
       * over the very request a later check dismissed unmarked. Another session — the
       * chain's next worker — is never this one's: its check contests nothing here.
       */
      const attempts = [
        ...new Set(
          observations
            .filter(
              (each) =>
                slice.includes(each.observationId) &&
                each.outcome === "positive" &&
                triages.has(each.observationId),
            )
            .map((each) => each.provenance.attemptId),
        ),
      ];
      if (attempts.length > 0) {
        const sessions = yield* sessionsOf(attempts);
        const sessionOf = (attemptId: string): string =>
          sessions.get(attemptId) ?? attemptId;
        const checks = yield* sql<{
          id: string;
          attempt_id: string;
          status: "valid" | "dismissed";
          verdict_reason: string | null;
          decided_by: "triager" | "operator" | null;
          requests: string;
        }>`SELECT id, attempt_id, status, verdict_reason, decided_by, requests
            FROM observation_triage
            WHERE attempt_id IN ${sql.in([...new Set([...attempts, ...sessions.keys()])])}
              AND subject = 'result' AND status IN ('valid', 'dismissed')
              AND NOT ${sql.literal(VOIDED_RESULT_SQL)}
            ORDER BY updated_at, id`.pipe(
          Effect.mapError(asDatabaseError("query")),
        );
        for (const observation of observations) {
          const state = triages.get(observation.observationId);
          const own = requests.get(observation.observationId);
          if (state === undefined || own === undefined) continue;
          const mine = new Set(own.map((each) => each.caidoId));
          const session = sessionOf(observation.provenance.attemptId);
          const last = checks
            .filter(
              (check) =>
                sessionOf(check.attempt_id) === session &&
                citedIdsOf(check.requests).some((id) => mine.has(id)),
            )
            .at(-1);
          if (last?.status === "dismissed") {
            const over = new Set(citedIdsOf(last.requests));
            triages.set(observation.observationId, {
              ...state,
              contested: {
                triageId: last.id,
                reason: last.verdict_reason,
                decidedBy: last.decided_by,
                // What the mark matched on (F6a review 2, L1), in the observation's order.
                requestIds: own
                  .map((each) => each.caidoId)
                  .filter((id) => over.has(id)),
                // Whose result it was, when not the observation's own attempt's.
                ...(last.attempt_id === observation.provenance.attemptId
                  ? {}
                  : { byAttemptId: last.attempt_id }),
              },
            });
          }
        }
      }
    }
    return observations.map((observation) => {
      const cited = requests.get(observation.observationId);
      const triage = triages.get(observation.observationId);
      const workerRefused =
        observation.outcome !== "positive" &&
        refused.has(observation.provenance.attemptId);
      return cited === undefined && triage === undefined && !workerRefused
        ? observation
        : {
            ...observation,
            ...(workerRefused ? { workerRefused: true as const } : {}),
            ...(cited === undefined ? {} : { requests: cited }),
            ...(triage === undefined ? {} : { triage }),
          };
    });
  });

  /** Observations for one intent, in store order, each in the format it was recorded in. */
  const observationsForIntent = Effect.fn(
    "ObservationStore.observationsForIntent",
  )(function* (intentId: string) {
    const rows = yield* selectForIntent(intentId).pipe(
      Effect.mapError(lift("observations", `intent:${intentId}`)),
    );
    const observations = yield* Effect.forEach(rows, toObservation);
    const links = yield* selectAssetLinksForIntent(intentId).pipe(
      Effect.mapError(lift("observation_assets", `intent:${intentId}`)),
    );
    return yield* withEvidence(withAssetLinks(observations, links));
  });

  /**
   * One finding's page (A14) with F5's **contested** mark on each observation it rests on
   * (F6a review 1, L3, ruled: carry the mark). The mark is the one every reader of an
   * observation already gets ({@link withEvidence}), read through the observations' own
   * intents, plus the requests the dismissed result check was over among those the
   * observation cites — the requests the finding names that the page and `read_finding`
   * flag. Nothing is left out of the finding: it says what it rests on.
   */
  const findingDetail = Effect.fn("ObservationStore.findingDetail")(function* (
    targetId: string,
    findingId: string,
    revision?: number,
  ) {
    const detail = yield* findingOperations.findingDetail(
      targetId,
      findingId,
      revision,
    );
    if (detail === undefined) return detail;
    // The intents it builds on list observations of their own (round findpage): the mark
    // goes with an observation wherever the page names it.
    const listed = [
      ...detail.observations,
      ...detail.builtOn.flatMap((each) => each.observations),
    ];
    if (listed.length === 0) return detail;
    const wanted = new Set(listed.map((each) => each.observationId));
    const marks = new Map<
      string,
      NonNullable<NonNullable<Observation["triage"]>["contested"]>
    >();
    for (const intentId of new Set(listed.map((each) => each.intentId)))
      // A row that no longer decodes fails the page as every other finding read does: as a
      // DatabaseError, the one failure FindingOperations.findingDetail declares.
      for (const observation of yield* observationsForIntent(intentId).pipe(
        Effect.mapError((error) =>
          error instanceof DatabaseError
            ? error
            : new DatabaseError({
                operation: "query",
                reason: "an observation a finding rests on could not be read",
                cause: error,
              }),
        ),
      )) {
        const contested = observation.triage?.contested;
        if (contested === undefined || !wanted.has(observation.observationId))
          continue;
        marks.set(observation.observationId, contested);
      }
    if (marks.size === 0) return detail;
    // The requests come with F5's mark (F6a review 2, L1): no second read of the check.
    const marked = (
      observation: FindingObservationView,
    ): FindingObservationView => {
      const mark = marks.get(observation.observationId);
      if (mark === undefined) return observation;
      return {
        ...observation,
        contested: {
          reason: mark.reason,
          decidedBy: mark.decidedBy,
          ...(mark.byAttemptId === undefined
            ? {}
            : { byAttemptId: mark.byAttemptId }),
          requestIds: mark.requestIds ?? [],
        },
      };
    };
    const view: FindingDetailView = {
      ...detail,
      observations: detail.observations.map(marked),
      builtOn: detail.builtOn.map((each) => ({
        ...each,
        observations: each.observations.map(marked),
      })),
    };
    return view;
  });

  /**
   * Every link that addresses a dimension raised under this intent.
   *
   * Two changes from the shape `0005` supported, both from the dimension rows. The join
   * is now through `observation_dimensions`, so "which dimension" is a key rather than a
   * parsed position. And the link is selected by the *raising* side, not the addressing
   * one: since the same-intent rule relaxed to same-goal with declared provenance
   * (migration `0009`), an observation under a sibling intent can address a dimension of
   * this one, and selecting by the addressing observation's intent would have silently
   * hidden exactly the link that relaxation exists to allow.
   *
   * Ordered by the raising observation's sequence then the addressing one's, so a reader
   * sees questions in graph order and, under each, the order work landed in.
   */
  const selectLinksForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: DimensionLinkRow,
    execute: (intentId) =>
      sql`SELECT links.observation_id, links.dimension_id, links.address,
            links.created_at,
            addressing.sequence AS addressing_sequence,
            addressing.outcome AS addressing_outcome,
            addressing.inconclusive_reason AS addressing_inconclusive_reason
          FROM observation_dimension_links AS links
          INNER JOIN observation_dimensions AS dimensions
            ON dimensions.id = links.dimension_id
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          INNER JOIN counted_observations AS addressing
            ON addressing.id = links.observation_id
          WHERE raising.intent_id = ${intentId}
            AND NOT ${REFUSED_OBSERVATION("addressing")}
          ORDER BY raising.sequence, dimensions.position, addressing.sequence`,
  });

  const dimensionLinksForIntent = Effect.fn(
    "ObservationStore.dimensionLinksForIntent",
  )(function* (intentId: string) {
    const rows = yield* selectLinksForIntent(intentId).pipe(
      Effect.mapError(
        lift("observation_dimension_links", `intent:${intentId}`),
      ),
    );
    return rows.map((row): DimensionLink => ({
      observationId: row.observation_id,
      dimensionId: row.dimension_id,
      address: row.address,
      addressingSequence: row.addressing_sequence,
      addressingOutcome: row.addressing_outcome,
      addressingInconclusiveReason: row.addressing_inconclusive_reason,
    }));
  });

  /**
   * Dimension rows as a briefing reads them, each with the path of the node it is about
   * (encv), read as the tree stands now: a merge renames it.
   */
  const storedDimensions = (
    rows: readonly (typeof StoredDimensionRow.Type)[],
  ): Effect.Effect<readonly StoredDimension[], DatabaseError> =>
    Effect.gen(function* () {
      const paths = new Map<string, string>();
      for (const nodeId of new Set(
        rows.flatMap((row) => (row.node_id === null ? [] : [row.node_id])),
      ))
        paths.set(nodeId, yield* surfaceOperations.nodePath(nodeId));
      return rows.map((row): StoredDimension => {
        const about = row.node_id === null ? undefined : paths.get(row.node_id);
        return {
          dimensionId: row.id,
          observationId: row.observation_id,
          position: row.position,
          text: row.text,
          address: dimensionAddress(row.observation_id, row.position),
          ...(about === undefined || about === "" ? {} : { about }),
        };
      });
    });

  const selectDimensionsForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: StoredDimensionRow,
    execute: (intentId) =>
      sql`SELECT dimensions.id, dimensions.observation_id, dimensions.position,
            dimensions.text, dimensions.created_at, dimensions.node_id
          FROM observation_dimensions AS dimensions
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          WHERE raising.intent_id = ${intentId}
          ORDER BY raising.sequence, dimensions.position`,
  });

  /**
   * Every dimension raised under one intent, in graph order.
   *
   * This is what a briefing reads, rather than re-deriving the list from each
   * observation's JSON column, so what a planner is shown is the same identity the write
   * boundary resolves an alias to. The alias is derived here from the row's own
   * observation and position.
   */
  const dimensionsForIntent = Effect.fn("ObservationStore.dimensionsForIntent")(
    function* (intentId: string) {
      const rows = yield* selectDimensionsForIntent(intentId).pipe(
        Effect.mapError(lift("observation_dimensions", `intent:${intentId}`)),
      );
      return yield* storedDimensions(rows);
    },
  );

  /**
   * Intents that declared they address a dimension raised under one intent, with how
   * much of their work is still outstanding.
   *
   * `attempts_open` counts attempts in the two statuses no definite answer has been
   * reached about, which is the same pair `unsettledAttempts` sweeps. It is what keeps
   * `scheduled` from becoming a state a question enters and never leaves: when the count
   * reaches zero and no addressing observation landed, the question is open again
   * (DECISIONS.md §17). An intent with no attempt at all reports `attempts_total = 0`,
   * and the caller reads that as "nothing has been dispatched yet" rather than as
   * "everything finished" — see `scheduleOf` in the briefing. One a planner round withdrew
   * before any attempt (round intentorder) is left out: it will not be dispatched, and
   * listed here it would hold its question as taken on for ever.
   */
  const selectSchedulesForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      dimension_id: Schema.String,
      intent_id: Schema.String,
      question: Schema.String,
      attempts_total: Schema.Int,
      attempts_open: Schema.Int,
    }),
    execute: (intentId) =>
      sql`SELECT declaring.addresses_dimension AS dimension_id,
            declaring.id AS intent_id,
            declaring.question AS question,
            COUNT(attempts.id) AS attempts_total,
            COALESCE(SUM(
              CASE WHEN attempts.status IN ('running', 'uncertain') THEN 1 ELSE 0 END
            ), 0) AS attempts_open
          FROM intents AS declaring
          INNER JOIN observation_dimensions AS dimensions
            ON dimensions.id = declaring.addresses_dimension
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          LEFT JOIN attempts ON attempts.intent_id = declaring.id
          WHERE raising.intent_id = ${intentId}
          GROUP BY declaring.id, declaring.addresses_dimension, declaring.question
          HAVING NOT (declaring.status = 'closed_by_planner' AND COUNT(attempts.id) = 0)
          ORDER BY declaring.created_at, declaring.id`,
  });

  const dimensionSchedulesForIntent = Effect.fn(
    "ObservationStore.dimensionSchedulesForIntent",
  )(function* (intentId: string) {
    const rows = yield* selectSchedulesForIntent(intentId).pipe(
      Effect.mapError(lift("intents", `addresses_dimension:${intentId}`)),
    );
    return rows.map((row): DimensionScheduleRow => ({
      dimensionId: row.dimension_id,
      intentId: row.intent_id,
      question: row.question,
      attemptsTotal: row.attempts_total,
      attemptsOpen: row.attempts_open,
    }));
  });

  /* ── The same four reads, scoped to a goal ─────────────────────────────────── */

  // A goal briefing needs every intent of the goal at once (the spec's decision 11), and
  // each of the four below is its `*ForIntent` sibling with the raising side's intent
  // joined to its goal.
  //
  // **What this does not do is find rows the per-intent reads would have missed.** All
  // four select by the *raising* side, and so do their siblings: `selectSchedulesForIntent`
  // is `WHERE raising.intent_id = ?` over *any* declaring intent, which is the design the
  // `0009` relaxation needs and which `briefing.ts` documents. Because a dimension belongs
  // to one observation and an observation to one intent, running the `*ForIntent` reads
  // over every intent of a goal and concatenating yields the same sets — including a
  // dimension raised under one intent and declared by a sibling, which is `scheduled`
  // either way.
  //
  // What the goal-scoped shape buys is the assembly, and that is worth the four statements:
  //
  // - **One statement instead of N + 1.** The caller does not have to read the intent list
  //   first and then fan out per intent, and a goal with thirty intents is four queries
  //   rather than a hundred and twenty.
  // - **One ascending order across the goal.** The observations arrive as the single
  //   sequence they were written in, not as N groups a caller would have to merge — and
  //   that ascending order is what makes a later briefing an extension of an earlier one.
  // - **One pass over a complete set.** `openQuestionsOf` is called once, over every
  //   dimension, link and declaration the goal holds, so the tail is grouped by dimension
  //   id in one place. Concatenating N partial answers would put the merge, and the
  //   question of whether it de-duplicated correctly, in the caller.

  const selectObservationsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: StoredObservationRow,
    execute: (goalId) =>
      sql.unsafe(
        // A subquery rather than a join: `observationColumns` is bare column names, and
        // joining `intents` would make `id`, `target_id` and `created_at` ambiguous.
        `SELECT ${observationColumns} FROM counted_observations AS observations
          WHERE intent_id IN (SELECT id FROM intents WHERE goal_id = ?)
          ORDER BY sequence`,
        [goalId],
      ),
  });

  /**
   * Every observation under any intent of one goal, ascending by sequence.
   *
   * Ascending across the whole goal, not grouped by intent: the sequence is the target's
   * own write order, so this is the order the evidence was actually recorded in. Which
   * intent each belongs to is on the observation's provenance.
   */
  const observationsForGoal = Effect.fn("ObservationStore.observationsForGoal")(
    function* (goalId: string) {
      const rows = yield* selectObservationsForGoal(goalId).pipe(
        Effect.mapError(lift("observations", `goal:${goalId}`)),
      );
      const observations = yield* Effect.forEach(rows, toObservation);
      const links = yield* selectAssetLinksForGoal(goalId).pipe(
        Effect.mapError(lift("observation_assets", `goal:${goalId}`)),
      );
      return yield* withEvidence(withAssetLinks(observations, links));
    },
  );

  /* ── The Observations page (A17, round obev) ──────────────────────────────────── */

  /**
   * One listed observation as the page query reads it: the row the list draws, with its
   * goal and the triage state behind it. A positive's own triage row is the one
   * `subject = 'observation'` row for it (unique, `0036`).
   */
  interface ObservationListRow {
    readonly id: string;
    readonly sequence: number;
    readonly outcome: "positive" | "negative" | "inconclusive";
    readonly worker_refused: number;
    readonly inconclusive_reason: string | null;
    readonly tested_claim: string;
    readonly result_line: string | null;
    readonly recorded_at: number;
    readonly attempt_id: string;
    readonly intent_id: string;
    readonly goal_id: string | null;
    readonly goal_title: string | null;
    readonly triage_id: string | null;
    readonly triage_status: string | null;
    readonly triage_cause: TriageCause | null;
    readonly triage_decided_by: "triager" | "operator" | null;
    readonly triage_reason: string | null;
    readonly triage_unchecked_at: number | null;
    readonly triage_checking: number;
  }

  /** A search pattern for `LIKE … ESCAPE '\\'`, or null for no search. */
  const likePattern = (text: string | undefined): string | null => {
    const trimmed = (text ?? "").trim();
    return trimmed === ""
      ? null
      : `%${trimmed.replace(/[\\%_]/gu, (each) => `\\${each}`)}%`;
  };

  interface ObservationFilter {
    readonly pattern: string | null;
    readonly outcome: ObservationOutcomeFilter | null;
    readonly goal: string | null;
    readonly id: string | null;
  }

  /**
   * Every observation of the target, dismissed ones included — the `observations` table,
   * not `counted_observations` — filtered on the server and newest first.
   */
  const selectObservationList = (
    filter: ObservationFilter,
    limit: number,
    offset: number,
  ) =>
    sql<ObservationListRow>`SELECT o.id AS id, o.sequence AS sequence,
          o.outcome AS outcome, o.inconclusive_reason AS inconclusive_reason,
          o.tested_claim AS tested_claim, o.result_line AS result_line,
          o.recorded_at AS recorded_at, o.attempt_id AS attempt_id,
          o.intent_id AS intent_id, i.goal_id AS goal_id, g.title AS goal_title,
          t.id AS triage_id, t.status AS triage_status, t.cause AS triage_cause,
          t.decided_by AS triage_decided_by, t.verdict_reason AS triage_reason,
          t.unchecked_at AS triage_unchecked_at,
          (t.id IS NOT NULL AND EXISTS (
             SELECT 1 FROM triage_runs AS r
              WHERE r.triage_id = t.id AND r.ended_at IS NULL)) AS triage_checking,
          ${REFUSED_OBSERVATION("o")} AS worker_refused
        FROM observations /* operator read: dismissed included */ AS o
        LEFT JOIN intents AS i ON i.id = o.intent_id
        LEFT JOIN goals AS g ON g.id = i.goal_id
        LEFT JOIN observation_triage AS t
          ON t.observation_id = o.id AND t.subject = 'observation'
        WHERE (${filter.pattern} IS NULL
               OR o.tested_claim LIKE ${filter.pattern} ESCAPE '\\'
               OR COALESCE(o.result_line, '') LIKE ${filter.pattern} ESCAPE '\\')
          AND (${filter.outcome} IS NULL
               OR (${filter.outcome} = 'triage_pending'
                   AND o.outcome = 'positive' AND t.status = 'pending')
               OR o.outcome = ${filter.outcome})
          AND (${filter.goal} IS NULL OR i.goal_id = ${filter.goal})
          AND (${filter.id} IS NULL OR o.id = ${filter.id})
        ORDER BY o.sequence DESC
        LIMIT ${limit} OFFSET ${offset}`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );

  const countObservationList = (filter: ObservationFilter) =>
    sql<{ n: number }>`SELECT COUNT(*) AS n
        FROM observations /* operator read: dismissed included */ AS o
        LEFT JOIN intents AS i ON i.id = o.intent_id
        LEFT JOIN observation_triage AS t
          ON t.observation_id = o.id AND t.subject = 'observation'
        WHERE (${filter.pattern} IS NULL
               OR o.tested_claim LIKE ${filter.pattern} ESCAPE '\\'
               OR COALESCE(o.result_line, '') LIKE ${filter.pattern} ESCAPE '\\')
          AND (${filter.outcome} IS NULL
               OR (${filter.outcome} = 'triage_pending'
                   AND o.outcome = 'positive' AND t.status = 'pending')
               OR o.outcome = ${filter.outcome})
          AND (${filter.goal} IS NULL OR i.goal_id = ${filter.goal})`.pipe(
      Effect.map((rows) => Number(rows[0]?.n ?? 0)),
      Effect.mapError(asDatabaseError("query")),
    );

  /** Stored rows by id, any format, dismissed included. */
  const selectObservationsByIds = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: StoredObservationRow,
    execute: (ids) =>
      sql.unsafe(
        `SELECT ${observationColumns} FROM observations /* operator read: dismissed included */ WHERE id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(ids)],
      ),
  });

  /** Stored rows by id, any format, dismissed included, in the order asked. */
  const observationsByIds = Effect.fnUntraced(function* (
    ids: readonly string[],
  ) {
    if (ids.length === 0) return [] as Observation[];
    const rows = yield* selectObservationsByIds(ids).pipe(
      Effect.mapError(lift("observations", "by id")),
    );
    const decoded = yield* Effect.forEach(rows, toObservation);
    const byId = new Map(decoded.map((each) => [each.observationId, each]));
    return ids.flatMap((id) => {
      const found = byId.get(id);
      return found === undefined ? [] : [found];
    });
  });

  /**
   * One list row with its triage in one of the five states (design review 2): dismissed
   * by you or a re-check, being checked (a run open), pending, valid — and contested,
   * the mark {@link withEvidence} puts on a valid one.
   */
  const toListRow = (
    row: ObservationListRow,
    contested: NonNullable<Observation["triage"]>["contested"] | undefined,
  ) => {
    const status: "valid" | "pending" | "checking" | "dismissed" | null =
      row.triage_id === null
        ? null
        : row.triage_status === "dismissed"
          ? "dismissed"
          : row.triage_status === "running" || Number(row.triage_checking) === 1
            ? "checking"
            : row.triage_status === "valid"
              ? "valid"
              : "pending";
    return {
      observationId: row.id,
      sequence: Number(row.sequence),
      outcome: row.outcome,
      ...(row.inconclusive_reason === null
        ? {}
        : {
            inconclusiveReason:
              row.inconclusive_reason as typeof InconclusiveReason.Type,
          }),
      testedClaim: row.tested_claim,
      resultLine: row.result_line,
      goalId: row.goal_id,
      goalTitle: row.goal_title,
      recordedAt: Number(row.recorded_at),
      ...(Number(row.worker_refused) === 1
        ? { workerRefused: true as const }
        : {}),
      ...(status === null || row.triage_id === null
        ? {}
        : {
            triage: {
              triageId: row.triage_id,
              status,
              cause: row.triage_cause,
              decidedBy: row.triage_decided_by,
              ...(status === "pending" && row.triage_unchecked_at !== null
                ? { unchecked: true as const }
                : {}),
              reason: status === "dismissed" ? row.triage_reason : null,
              ...(status === "valid" && contested !== undefined
                ? {
                    contested: {
                      decidedBy: contested.decidedBy,
                      requestIds: [...(contested.requestIds ?? [])],
                      reason: contested.reason,
                    },
                  }
                : {}),
            },
          }),
    };
  };

  /** The contested marks of some listed rows, read as every observation read reads them. */
  const contestedOf = Effect.fnUntraced(function* (
    rows: readonly ObservationListRow[],
  ) {
    const valid = rows
      .filter((row) => row.triage_status === "valid")
      .map((row) => row.id);
    const read = yield* withEvidence(yield* observationsByIds(valid));
    return new Map(
      read.flatMap((each) =>
        each.triage?.contested === undefined
          ? []
          : [[each.observationId, each.triage.contested] as const],
      ),
    );
  });

  /**
   * One page of the target's observations (A17), newest first, filtered here: the search
   * over claim and result line, the outcome (or `triage_pending`), the goal. A page past
   * the end is the last page.
   */
  const targetObservationsPage = Effect.fn(
    "ObservationStore.targetObservationsPage",
  )(function* (input: {
    readonly q?: string | undefined;
    readonly outcome?: ObservationOutcomeFilter | undefined;
    readonly goal?: string | undefined;
    readonly page: number;
    readonly pageSize: number;
  }) {
    const filter: ObservationFilter = {
      pattern: likePattern(input.q),
      outcome: input.outcome ?? null,
      goal: input.goal === undefined || input.goal === "" ? null : input.goal,
      id: null,
    };
    const total = yield* countObservationList(filter);
    const all = yield* countObservationList({
      pattern: null,
      outcome: null,
      goal: null,
      id: null,
    });
    const pages = Math.max(1, Math.ceil(total / input.pageSize));
    const page = Math.min(Math.max(1, Math.floor(input.page)), pages);
    const rows = yield* selectObservationList(
      filter,
      input.pageSize,
      (page - 1) * input.pageSize,
    );
    const contested = yield* contestedOf(rows);
    const goals = yield* sql<{
      id: string;
      title: string;
    }>`SELECT id, title FROM goals ORDER BY created_at DESC, id DESC`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
    return {
      observations: rows.map((row) => toListRow(row, contested.get(row.id))),
      total,
      all,
      page,
      pageSize: input.pageSize,
      goals: goals.map((goal) => ({ goalId: goal.id, title: goal.title })),
    };
  });

  /**
   * One observation in full for the page's panel (A17 O3/O4), dismissed or not: its row,
   * the stored record with its cited requests and asset links, its dimensions with the node
   * each names, each asset's Surface graph node, its triage claim with the claim's runs,
   * and the intent and attempt it was recorded under. `undefined` for an id the target
   * does not hold.
   */
  const targetObservationDetail = Effect.fn(
    "ObservationStore.targetObservationDetail",
  )(function* (observationId: string) {
    const rows = yield* selectObservationList(
      { pattern: null, outcome: null, goal: null, id: observationId },
      1,
      0,
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const [stored] = yield* observationsByIds([observationId]);
    if (stored === undefined) return undefined;
    const links = yield* sql<
      typeof ObservationAssetRow.Type & { node_id: string | null }
    >`SELECT oa.observation_id AS observation_id, oa.asset_id AS asset_id,
            a.kind AS kind, a.identity AS identity, oa.relation AS relation,
            sna.node_id AS node_id
          FROM observation_assets oa
          JOIN assets a ON a.id = oa.asset_id
          LEFT JOIN surface_node_assets sna ON sna.asset_id = oa.asset_id
          WHERE oa.observation_id = ${observationId}
          ORDER BY oa.position IS NULL, oa.position, oa.relation, a.identity`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
    const [observation] = yield* withEvidence(withAssetLinks([stored], links));
    if (observation === undefined) return undefined;
    const paths = new Map<string, string>();
    for (const nodeId of new Set(
      links.flatMap((link) => (link.node_id === null ? [] : [link.node_id])),
    ))
      paths.set(nodeId, yield* surfaceOperations.nodePath(nodeId));
    const dimensionRows = yield* sql<
      typeof StoredDimensionRow.Type
    >`SELECT id, observation_id, position, text, created_at, node_id
          FROM observation_dimensions
          WHERE observation_id = ${observationId}
          ORDER BY position`.pipe(Effect.mapError(asDatabaseError("query")));
    const dimensions = yield* storedDimensions(dimensionRows);
    const triage =
      row.triage_id === null
        ? undefined
        : yield* triageOperations.triage(row.triage_id);
    const intent = yield* sql<{
      question: string;
    }>`SELECT question FROM intents WHERE id = ${row.intent_id}`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
    const attempt = yield* sql<{
      definition_id: string | null;
      status: string;
    }>`SELECT definition_id, status FROM attempts WHERE id = ${row.attempt_id}`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
    const contested = observation.triage?.contested;
    return {
      row: toListRow(row, contested),
      observation,
      dimensions: dimensions.map((dimension) => ({
        address: dimension.address,
        text: dimension.text,
        ...(dimension.about === undefined ? {} : { about: dimension.about }),
      })),
      assets: links.map((link) => {
        const path =
          link.node_id === null ? undefined : paths.get(link.node_id);
        return {
          assetId: link.asset_id,
          kind: link.kind,
          identity: link.identity,
          relation: link.relation,
          nodePath: path === undefined || path === "" ? null : path,
        };
      }),
      placedOn: yield* surfaceOperations.observationPlacement(observationId),
      triage,
      intent: {
        intentId: row.intent_id,
        question: intent[0]?.question ?? "",
      },
      attempt: {
        attemptId: row.attempt_id,
        definitionId: attempt[0]?.definition_id ?? null,
        running: attempt[0]?.status === "running",
      },
    };
  });

  /* ── The Event log page (A18, round obev) ─────────────────────────────────────── */

  interface EventListRow {
    readonly id: string;
    readonly sequence: number;
    readonly kind: string;
    readonly payload: string;
    readonly caller_scope: string | null;
    readonly intent_id: string | null;
    readonly attempt_id: string | null;
    readonly subject_id: string;
    readonly recorded_at: number;
  }

  /**
   * One page of the target's events (A18), newest first. The kind groups and the search
   * run here: the groups through the kinds the log holds (each in exactly one group, by
   * {@link eventGroupOf}), the search over the kind, its label, the payload and the caller
   * scope. Also the names the rows link to: goals, intents, attempts with their worker
   * definition, observations by number, and planner rounds by their number in their goal.
   */
  const eventsPage = Effect.fn("ObservationStore.eventsPage")(
    function* (input: {
      readonly q?: string | undefined;
      readonly groups: readonly EventGroup[];
      readonly page: number;
      readonly pageSize: number;
    }) {
      const kinds = (yield* sql<{
        kind: string;
      }>`SELECT DISTINCT kind FROM events`.pipe(
        Effect.mapError(asDatabaseError("query")),
      )).map((row) => row.kind);
      const wanted = new Set(input.groups);
      const kindFilter =
        wanted.size === 0
          ? null
          : JSON.stringify(
              kinds.filter((kind) => wanted.has(eventGroupOf(kind))),
            );
      const pattern = likePattern(input.q);
      const asked = (input.q ?? "").trim().toLowerCase();
      const labelled = JSON.stringify(
        asked === ""
          ? []
          : kinds.filter((kind) =>
              eventLabel(kind).toLowerCase().includes(asked),
            ),
      );
      const where = {
        kinds: kindFilter,
        pattern,
        labelled,
      };
      const counted = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM events
        WHERE (${where.kinds} IS NULL
               OR kind IN (SELECT value FROM json_each(${where.kinds})))
          AND (${where.pattern} IS NULL
               OR kind LIKE ${where.pattern} ESCAPE '\\'
               OR payload LIKE ${where.pattern} ESCAPE '\\'
               OR COALESCE(caller_scope, '') LIKE ${where.pattern} ESCAPE '\\'
               OR kind IN (SELECT value FROM json_each(${where.labelled})))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const total = Number(counted[0]?.n ?? 0);
      const everything = yield* sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM events`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const pages = Math.max(1, Math.ceil(total / input.pageSize));
      const page = Math.min(Math.max(1, Math.floor(input.page)), pages);
      const rows = yield* sql<EventListRow>`SELECT id, sequence, kind, payload,
          caller_scope, intent_id, attempt_id, subject_id, recorded_at
        FROM events
        WHERE (${where.kinds} IS NULL
               OR kind IN (SELECT value FROM json_each(${where.kinds})))
          AND (${where.pattern} IS NULL
               OR kind LIKE ${where.pattern} ESCAPE '\\'
               OR payload LIKE ${where.pattern} ESCAPE '\\'
               OR COALESCE(caller_scope, '') LIKE ${where.pattern} ESCAPE '\\'
               OR kind IN (SELECT value FROM json_each(${where.labelled})))
        ORDER BY sequence DESC
        LIMIT ${input.pageSize} OFFSET ${(page - 1) * input.pageSize}`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const events = rows.map((row) => {
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload) as unknown;
        } catch {
          payload = null;
        }
        return {
          eventId: row.id,
          sequence: Number(row.sequence),
          kind: row.kind,
          payload,
          callerScope: row.caller_scope,
          intentId: row.intent_id,
          attemptId: row.attempt_id,
          subjectId: row.subject_id,
          recordedAt: Number(row.recorded_at),
        };
      });
      // Every id the page names, wherever it was found: the columns, the payload, the subject.
      const ids = new Set<string>();
      for (const event of events) {
        for (const id of [event.intentId, event.attemptId, event.subjectId])
          if (id !== null) ids.add(id);
        if (event.payload !== null && typeof event.payload === "object")
          for (const value of Object.values(event.payload))
            if (typeof value === "string" && value.length < 200) ids.add(value);
        const scope = event.callerScope ?? "";
        for (const part of scope.split("/")) if (part !== "") ids.add(part);
      }
      const list = JSON.stringify([...ids]);
      const intents = yield* sql<{
        id: string;
        question: string;
        goal_id: string;
      }>`SELECT id, question, goal_id FROM intents
        WHERE id IN (SELECT value FROM json_each(${list}))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const attempts = yield* sql<{
        id: string;
        definition_id: string | null;
        intent_id: string;
        goal_id: string | null;
      }>`SELECT a.id AS id, a.definition_id AS definition_id, a.intent_id AS intent_id,
            i.goal_id AS goal_id
        FROM attempts AS a LEFT JOIN intents AS i ON i.id = a.intent_id
        WHERE a.id IN (SELECT value FROM json_each(${list}))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const observations = yield* sql<{
        id: string;
        sequence: number;
      }>`SELECT id, sequence FROM observations /* operator read: dismissed included */
        WHERE id IN (SELECT value FROM json_each(${list}))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      const rounds = yield* sql<{
        id: string;
        goal_id: string;
        number: number;
      }>`SELECT r.id AS id, r.goal_id AS goal_id,
            (SELECT COUNT(*) FROM planner_rounds AS earlier
              WHERE earlier.goal_id = r.goal_id
                AND (earlier.started_at < r.started_at
                     OR (earlier.started_at = r.started_at AND earlier.id <= r.id)))
              AS number
        FROM planner_rounds AS r
        WHERE r.id IN (SELECT value FROM json_each(${list}))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      // A goal is often reached only through the row's intent, attempt or round, never named on
      // the page itself (a Kind filter on Observations or Triage leaves no goal.* row to name it).
      const goalIds = new Set(ids);
      for (const each of [...intents, ...attempts, ...rounds])
        if (each.goal_id !== null) goalIds.add(each.goal_id);
      const goalList = JSON.stringify([...goalIds]);
      const goals = yield* sql<{ id: string; title: string }>`SELECT id, title
        FROM goals WHERE id IN (SELECT value FROM json_each(${goalList}))`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      return {
        events,
        total,
        all: Number(everything[0]?.n ?? 0),
        page,
        pageSize: input.pageSize,
        goals: new Map(goals.map((goal) => [goal.id, goal.title] as const)),
        intents: new Map(
          intents.map(
            (intent) =>
              [
                intent.id,
                { question: intent.question, goalId: intent.goal_id },
              ] as const,
          ),
        ),
        attempts: new Map(
          attempts.map(
            (attempt) =>
              [
                attempt.id,
                {
                  definitionId: attempt.definition_id,
                  intentId: attempt.intent_id,
                  goalId: attempt.goal_id,
                },
              ] as const,
          ),
        ),
        observations: new Map(
          observations.map((each) => [each.id, Number(each.sequence)] as const),
        ),
        rounds: new Map(
          rounds.map(
            (round) =>
              [
                round.id,
                { goalId: round.goal_id, number: Number(round.number) },
              ] as const,
          ),
        ),
      };
    },
  );

  const selectLinksForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: DimensionLinkRow,
    execute: (goalId) =>
      sql`SELECT links.observation_id, links.dimension_id, links.address,
            links.created_at,
            addressing.sequence AS addressing_sequence,
            addressing.outcome AS addressing_outcome,
            addressing.inconclusive_reason AS addressing_inconclusive_reason
          FROM observation_dimension_links AS links
          INNER JOIN observation_dimensions AS dimensions
            ON dimensions.id = links.dimension_id
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          INNER JOIN intents AS raisingIntent
            ON raisingIntent.id = raising.intent_id
          INNER JOIN counted_observations AS addressing
            ON addressing.id = links.observation_id
          WHERE raisingIntent.goal_id = ${goalId}
            AND NOT ${REFUSED_OBSERVATION("addressing")}
          ORDER BY raising.sequence, dimensions.position, addressing.sequence`,
  });

  /**
   * Every link that addresses a dimension raised under any intent of one goal.
   *
   * Selected by the *raising* side, like {@link dimensionLinksForIntent} and for the same
   * reason: the addressing observation may sit under a sibling intent, or under another
   * goal entirely, and selecting by it would hide the link the same-intent relaxation
   * (migration `0009`) exists to allow.
   */
  const dimensionLinksForGoal = Effect.fn(
    "ObservationStore.dimensionLinksForGoal",
  )(function* (goalId: string) {
    const rows = yield* selectLinksForGoal(goalId).pipe(
      Effect.mapError(lift("observation_dimension_links", `goal:${goalId}`)),
    );
    return rows.map((row): DimensionLink => ({
      observationId: row.observation_id,
      dimensionId: row.dimension_id,
      address: row.address,
      addressingSequence: row.addressing_sequence,
      addressingOutcome: row.addressing_outcome,
      addressingInconclusiveReason: row.addressing_inconclusive_reason,
    }));
  });

  const selectDimensionsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: StoredDimensionRow,
    execute: (goalId) =>
      sql`SELECT dimensions.id, dimensions.observation_id, dimensions.position,
            dimensions.text, dimensions.created_at, dimensions.node_id
          FROM observation_dimensions AS dimensions
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          INNER JOIN intents AS raisingIntent
            ON raisingIntent.id = raising.intent_id
          WHERE raisingIntent.goal_id = ${goalId}
          ORDER BY raising.sequence, dimensions.position`,
  });

  /**
   * Every dimension raised under any intent of one goal, in graph order.
   *
   * **One row per dimension, by construction.** A dimension belongs to exactly one
   * observation and an observation to exactly one intent, so neither join can multiply a
   * row and no de-duplication step is needed or performed here. Two observations that
   * recorded the same sentence recorded two dimensions and stay two rows — see
   * `openQuestionsOf`, which is where that rule is written down.
   */
  const dimensionsForGoal = Effect.fn("ObservationStore.dimensionsForGoal")(
    function* (goalId: string) {
      const rows = yield* selectDimensionsForGoal(goalId).pipe(
        Effect.mapError(lift("observation_dimensions", `goal:${goalId}`)),
      );
      return yield* storedDimensions(rows);
    },
  );

  const selectDimensionText = SqlSchema.findOneOption({
    Request: Schema.Struct({
      observationId: Schema.String,
      position: Schema.Int,
    }),
    Result: Schema.Struct({ text: Schema.String }),
    execute: (request) =>
      sql`SELECT text FROM observation_dimensions
          WHERE observation_id = ${request.observationId}
            AND position = ${request.position}`,
  });

  /**
   * The words of one dimension by its address, whatever has become of the observation that
   * raised it — dismissed included, which {@link dimensionsForGoal} leaves out (Follow-ups
   * D, RV-N2): an intent declared for it keeps the question it was made for. `undefined`
   * for an address that names no dimension.
   */
  const dimensionText = Effect.fn("ObservationStore.dimensionText")(function* (
    address: string,
  ) {
    const parsed = parseDimensionAddress(address);
    if (parsed === undefined) return undefined;
    const row = yield* selectDimensionText({
      observationId: parsed.observationId,
      position: parsed.index,
    }).pipe(Effect.mapError(lift("observation_dimensions", address)));
    return Option.isSome(row) ? row.value.text : undefined;
  });

  const selectSchedulesForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      dimension_id: Schema.String,
      intent_id: Schema.String,
      question: Schema.String,
      attempts_total: Schema.Int,
      attempts_open: Schema.Int,
    }),
    execute: (goalId) =>
      sql`SELECT declaring.addresses_dimension AS dimension_id,
            declaring.id AS intent_id,
            declaring.question AS question,
            COUNT(attempts.id) AS attempts_total,
            COALESCE(SUM(
              CASE WHEN attempts.status IN ('running', 'uncertain') THEN 1 ELSE 0 END
            ), 0) AS attempts_open
          FROM intents AS declaring
          INNER JOIN observation_dimensions AS dimensions
            ON dimensions.id = declaring.addresses_dimension
          INNER JOIN counted_observations AS raising
            ON raising.id = dimensions.observation_id
          INNER JOIN intents AS raisingIntent
            ON raisingIntent.id = raising.intent_id
          LEFT JOIN attempts ON attempts.intent_id = declaring.id
          WHERE raisingIntent.goal_id = ${goalId}
          GROUP BY declaring.id, declaring.addresses_dimension, declaring.question
          HAVING NOT (declaring.status = 'closed_by_planner' AND COUNT(attempts.id) = 0)
          ORDER BY declaring.created_at, declaring.id`,
  });

  /**
   * Every intent that declared it addresses a dimension raised under this goal, with how
   * much of its work is still outstanding.
   *
   * Selected by the raising side's goal, like the three above, so a dimension raised under
   * one intent and taken on by a *sibling* intent of the same goal comes back here. So does
   * it from {@link dimensionSchedulesForIntent}, which selects by the raising side too —
   * this read is not what makes that dimension `scheduled`. What it is, is every such
   * declaration for every dimension of the goal in one answer, keyed by dimension id, which
   * is what lets the briefing's tail be grouped in a single pass.
   *
   * The declaring intent is not restricted to this goal: what the row reports is that
   * somebody declared this dimension, and `intentId` says who, so a reader can see a
   * cross-goal declaration rather than have it dropped.
   */
  const dimensionSchedulesForGoal = Effect.fn(
    "ObservationStore.dimensionSchedulesForGoal",
  )(function* (goalId: string) {
    const rows = yield* selectSchedulesForGoal(goalId).pipe(
      Effect.mapError(lift("intents", `goal:${goalId}`)),
    );
    return rows.map((row): DimensionScheduleRow => ({
      dimensionId: row.dimension_id,
      intentId: row.intent_id,
      question: row.question,
      attemptsTotal: row.attempts_total,
      attemptsOpen: row.attempts_open,
    }));
  });

  const selectSequence = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SequenceRow,
    execute: (name) =>
      sql`SELECT value FROM sequence_cursor WHERE name = ${name}`,
  });

  const sequenceNamed = (name: string) =>
    selectSequence(name).pipe(
      Effect.map(Option.getOrElse(() => ({ value: 0 }))),
      Effect.map((row) => row.value),
      Effect.mapError((error) =>
        error._tag === "SqlError"
          ? asDatabaseError("query")(error)
          : new DatabaseError({
              operation: "query",
              reason: "sequence_cursor did not decode",
              cause: error,
            }),
      ),
    );

  const currentSequence = sequenceNamed(SEQUENCE_NAME);

  /**
   * The last sequence the event log assigned, or `0` for a file nothing has written to.
   *
   * **A separate counter from {@link currentSequence}, which is the observations'**, and the
   * two must not be confused: they advance at different rates — one mutation writes one
   * event and not necessarily an observation — so reading one for the other would be
   * reporting a position in a log that nobody is reading.
   *
   * Taken from `sequence_cursor` rather than `SELECT MAX(sequence) FROM events`, because
   * the counter is bumped *inside* the writing transaction and a rolled-back mutation
   * therefore leaves it untouched (`store.test.ts`: "a refused mutation leaves no event
   * sequence gap"). The two answers agree, and this one is a single-row lookup on a primary
   * key rather than a scan.
   *
   * What it is for: a consumer opening a cursor read needs to know where the end is, so it
   * can say whether it is showing the whole log or a bounded tail of it.
   */
  const currentEventSequence = sequenceNamed(EVENT_SEQUENCE_NAME);

  const selectIntent = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IntentJoinRow,
    execute: (intentId) =>
      sql`SELECT intents.id AS intent_id, intents.question AS question,
            intents.target_id AS target_id, goals.title AS goal
          FROM intents
          INNER JOIN goals ON intents.goal_id = goals.id
          WHERE intents.id = ${intentId}`,
  });

  const loadIntent = Effect.fn("ObservationStore.loadIntent")(function* (
    intentId: string,
  ) {
    const row = yield* selectIntent(intentId).pipe(
      Effect.mapError((error) =>
        error._tag === "SqlError"
          ? asDatabaseError("query")(error)
          : new DatabaseError({
              operation: "query",
              reason: "intents row did not decode",
              cause: error,
            }),
      ),
    );
    return Option.match(row, {
      onNone: () => undefined,
      onSome: (value): IntentRow => ({
        intentId: value.intent_id,
        question: value.question,
        targetId: value.target_id,
        goal: value.goal,
      }),
    });
  });

  const selectAttempt = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, targetId: Schema.String }),
    Result: AttemptRow,
    execute: (request) =>
      sql.unsafe(
        `SELECT ${attemptColumns} FROM attempts WHERE id = ? AND target_id = ?`,
        [request.id, request.targetId],
      ),
  });

  const loadAttempt = Effect.fn("ObservationStore.loadAttempt")(function* (
    attemptId: string,
    targetId: string,
  ) {
    const row = yield* selectAttempt({ id: attemptId, targetId }).pipe(
      Effect.mapError(lift("attempts", attemptId)),
    );
    return Option.getOrUndefined(row);
  });

  const selectUnsettled = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AttemptRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${attemptColumns} FROM attempts
         WHERE status IN ('running', 'uncertain')
           AND NOT (status = 'uncertain' AND EXISTS (
             SELECT 1 FROM attempts AS later
              WHERE later.continues_attempt_id = attempts.id
                AND later.start_refusal IS NULL))
         ORDER BY started_at, id`,
        [],
      ),
  });

  /**
   * Attempts no definite answer has been reached about: `running` and `uncertain`.
   *
   * This is the recovery entry point, and it is deliberately wider than "running". A
   * `running` row after a restart means a previous process left an attempt unsettled. An
   * `uncertain` row means reconciliation already ran and could not find out — which is
   * an admission, not a conclusion, and {@link decideRecovery} allows a later definite
   * answer to refine it. Reading only `running` here is what previously made that
   * refinement unreachable in practice: the first sweep moved the row out of `running`,
   * and no later sweep ever looked at it again.
   *
   * The two statuses are named rather than derived as "not final", because they are
   * exactly the two {@link decideRecovery} has rules for. A row holding something else —
   * which nothing writes, but an adopted database is not something we get to assume
   * about — is left alone instead of being fed to a decision that would read it as
   * `running` and move it.
   *
   * **An `uncertain` attempt whose session a later attempt reopened is not asked again**
   * (bug-forge C4): its harness session is the later attempt's now, so what the harness says
   * of it is about the later attempt's turns, and would refine this one with an answer that
   * is not its own. It stays `uncertain`, which is what is known of it.
   */
  const unsettledAttempts = Effect.fn("ObservationStore.unsettledAttempts")(
    function* () {
      return yield* selectUnsettled().pipe(
        Effect.mapError(lift("attempts", "status:unsettled")),
      );
    },
  );

  /** How many of the target's workers are at work now (round needsyou). */
  const runningWorkers = Effect.fn("ObservationStore.runningWorkers")(
    function* () {
      const rows = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM attempts WHERE status = 'running'`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      return Number(rows[0]?.count ?? 0);
    },
  );

  const selectReplaced = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ replaces_attempt_id: Schema.String }),
    execute: () =>
      sql.unsafe(
        `SELECT DISTINCT replaces_attempt_id FROM attempts
         WHERE replaces_attempt_id IS NOT NULL`,
        [],
      ),
  });

  /**
   * Every attempt that some later attempt already carries on from (S7).
   *
   * The guard that stops a continuation being owed for ever. A continued attempt keeps its
   * `uncertain` row — recovery never regresses a status and nothing refines "we could not
   * find out" into an answer — so {@link unsettledAttempts} returns it on every boot from
   * now until the file is deleted. Without this, every boot would read the same abandoned
   * attempt, be told the same `abandoned` by the harness, and open another replacement for
   * a slice something is already working.
   *
   * It is a read of the `replaces_attempt_id` column and nothing cleverer, which is what
   * makes it true rather than nearly true: a replacement exists exactly when a row names
   * this attempt, and that row is written in the same transaction as the replacement
   * itself.
   *
   * A replacement that was *itself* abandoned is not in this set, so it is continued in
   * turn — which is correct, because the slice is still owed — and it is the chain the cap
   * counts.
   */
  const replacedAttemptIds = Effect.fn("ObservationStore.replacedAttemptIds")(
    function* () {
      const rows = yield* selectReplaced().pipe(
        Effect.mapError(lift("attempts", "replaces_attempt_id")),
      );
      return new Set(rows.map((row) => row.replaces_attempt_id));
    },
  );

  const selectRecoveries = SqlSchema.findAll({
    Request: Schema.String,
    Result: AttemptRecoveryRow,
    execute: (attemptId) =>
      // `rowid`, not the timestamp: two reconciliations in the same millisecond are
      // ordinary, and ordering them by `first_reconciled_at` would then fall back to
      // whatever the tiebreaker column happened to sort as. `rowid` is insertion order
      // and an upsert preserves it, so this is "in the order first seen". It requires
      // the table to keep its implicit rowid — it must not become `WITHOUT ROWID`.
      sql.unsafe(
        `SELECT ${recoveryColumns} FROM attempt_recoveries WHERE attempt_id = ?
         ORDER BY rowid`,
        [attemptId],
      ),
  });

  const recoveriesForAttempt = Effect.fn(
    "ObservationStore.recoveriesForAttempt",
  )(function* (attemptId: string) {
    return yield* selectRecoveries(attemptId).pipe(
      Effect.mapError(lift("attempt_recoveries", attemptId)),
    );
  });

  const selectRecentRecoveries = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RecentRecoveryRow,
    // The latest reconciliation per attempt, only while its resulting status is still
    // current. A run that later settled normally must not keep a "still running" notice.
    execute: () => sql`SELECT r.attempt_id, a.intent_id, i.goal_id, a.status,
        r.disposition, r.observed_status, r.detail, r.last_reconciled_at
      FROM attempt_recoveries AS r JOIN attempts AS a ON a.id = r.attempt_id
        LEFT JOIN intents AS i ON i.id = a.intent_id
      WHERE r.rowid = (SELECT r2.rowid FROM attempt_recoveries AS r2
        WHERE r2.attempt_id = r.attempt_id
        ORDER BY r2.last_reconciled_at DESC, r2.rowid DESC LIMIT 1)
        AND a.status = r.resulting_status
      ORDER BY r.last_reconciled_at DESC, r.rowid DESC LIMIT 20`,
  });
  const recentRecoveries = Effect.fn("ObservationStore.recentRecoveries")(
    function* () {
      return yield* selectRecentRecoveries().pipe(
        Effect.mapError(lift("attempt_recoveries", "recent")),
      );
    },
  );

  const selectPlannerLineage = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ harness_session_id: Schema.String }),
    execute: (goalId) =>
      sql`SELECT harness_session_id FROM planner_lineages
          WHERE goal_id = ${goalId}`,
  });

  /**
   * The harness session later planner rounds on this **goal** should be opened under.
   *
   * Keyed by goal since migration `0019`: one planner works one goal, so one lineage per
   * goal is what the table means. A hint, not a fact — the id names a row in the harness's
   * storage, which can be cleared without ours changing. A caller confirms it and records
   * a replacement when it cannot; nothing in the investigation depends on the answer
   * either way.
   */
  const plannerLineage = Effect.fn("ObservationStore.plannerLineage")(
    function* (goalId: string) {
      const row = yield* selectPlannerLineage(goalId).pipe(
        Effect.mapError(lift("planner_lineages", goalId)),
      );
      return Option.match(row, {
        onNone: () => undefined,
        onSome: (value) => value.harness_session_id,
      });
    },
  );

  /**
   * Records the lineage for a goal, replacing any earlier one.
   *
   * An upsert rather than an insert: a lineage the harness has forgotten is replaced by
   * the next round, and there is exactly one current answer per goal.
   */
  const recordPlannerLineage = Effect.fn(
    "ObservationStore.recordPlannerLineage",
  )(function* (goalId: string, harnessSessionId: string) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO planner_lineages (goal_id, harness_session_id, created_at)
      VALUES (${goalId}, ${harnessSessionId}, ${now})
      ON CONFLICT(goal_id) DO UPDATE SET
        harness_session_id = excluded.harness_session_id,
        created_at = excluded.created_at`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
  });

  /**
   * Opens a planner round and returns the write authority a credential for it must carry.
   *
   * The round-shaped counterpart of {@link seedAttempt}, with three differences that are
   * each a decision rather than an omission:
   *
   * - **It is not idempotent.** `seedAttempt` re-seeds harmlessly because a demo re-runs;
   *   a round id that already exists is refused as a `conflict` here, because handing back
   *   authority over somebody else's live round is the one mistake this slice exists to
   *   prevent. Ids come from `identifier.newRoundId`, so a collision is a bug, not a retry.
   * - **It refuses a second running round on the same goal, naming the holder.** One round
   *   per goal at a time (the spec's decision 7). This is the *durable* half of that claim
   *   and it holds across processes; the in-process half — claiming the goal synchronously
   *   before the fiber forks — is the `FiberMap` slice 5 adds, and it is what stops two
   *   starts in the same process racing before either row exists. Neither half replaces
   *   the other, and the index on `(goal_id, status)` is what makes this one cheap.
   * - **It appends `plan.round.started`, unconditionally.** Unlike {@link seedAttempt},
   *   which reads the row first because re-seeding is idempotent, this is not idempotent
   *   at all: a round id that already exists is refused above, so reaching the insert
   *   means a round really began and exactly one event says so. The pair matters more for
   *   a round than for an attempt — a round's prose is never persisted, so these two
   *   records are the only durable trace that it happened at all (the spec's decisions 14
   *   and 16).
   *
   * An ended goal is refused: ending a goal blocks new dispatch and planner wake-ups
   * (decision 8), and opening a round is a planner wake-up.
   *
   * `startedAtSequence` is read inside the transaction and is **provenance** — see
   * {@link RoundAuthority.startedAtSequence}. Nothing treats it as a snapshot.
   */
  const openRound = Effect.fn("ObservationStore.openRound")(function* (
    host: HostContext,
    input: OpenRoundInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const goal = yield* goalAuthorityRow(input.goalId).pipe(
            Effect.mapError(lift("goals", input.goalId)),
          );
          if (Option.isNone(goal) || goal.value.target_id !== host.targetId) {
            return yield* new MutationError({
              reason: "unauthorized",
              detail: `goal ${input.goalId} does not belong to target ${host.targetId}, so no planner round can be opened under it`,
            });
          }
          if (goal.value.status !== "running") {
            return yield* new MutationError({
              reason: "invalid",
              detail:
                goal.value.status === "paused"
                  ? `goal ${input.goalId} is paused; a paused goal starts no new planner rounds until it is resumed, so none was opened`
                  : `goal ${input.goalId} is ${goal.value.status}; ending a goal blocks new planner rounds under it, so none was opened`,
            });
          }
          const clash = yield* roundOrFail(input.roundId);
          if (clash !== undefined) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `round ${input.roundId} already exists under goal ${clash.goal_id}; a round id is minted per round and is never reused`,
            });
          }
          const live = yield* selectRunningRoundOfGoal(input.goalId).pipe(
            Effect.mapError(lift("planner_rounds", input.goalId)),
          );
          if (Option.isSome(live)) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `goal ${input.goalId} already has round ${live.value.id} running; one planner round works a goal at a time, so this one was not opened`,
            });
          }
          const startedAtSequence = yield* sequenceNamed(SEQUENCE_NAME);
          const chain = input.chain ?? null;
          yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
              write_fence, harness_session_id, harness_instance_id, provider_id,
              model_id, started_at_sequence, budget, disposition, started_at, ended_at,
              chain, started_by, started_for, briefed_at_sequence, briefed_at)
            VALUES (${input.roundId}, ${input.goalId}, ${host.targetId}, 'running',
                    0, ${input.harnessSessionId}, ${input.harnessInstanceId},
                    ${input.providerId}, ${input.modelId}, ${startedAtSequence},
                    ${input.budget}, NULL, ${now}, NULL,
                    ${chain === null ? null : encodeRoundChain(chain)},
                    ${input.startedBy ?? null},
                    ${input.startedFor === undefined || input.startedFor.length === 0 ? null : JSON.stringify(input.startedFor)},
                    ${input.briefedAt?.sequence ?? null}, ${input.briefedAt?.at ?? null})`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          // The chain is fixed here, with the row: a settings change applies from the next
          // round (goal-loop slice 4a).
          if (chain !== null)
            yield* chainOperations.insertStages(input.roundId, chain);
          // The notes the round's briefing listed, still waiting, become its set — fixed
          // here like its chain: a note sent from now on waits for the next round
          // (goal-loop slice 4b).
          yield* channelOperations.takeNotes(
            input.roundId,
            input.goalId,
            input.notes,
          );
          yield* appendRoundEvent({
            kind: "plan.round.started",
            targetId: host.targetId,
            roundId: input.roundId,
            operation: "open_round",
            payload: {
              roundId: input.roundId,
              goalId: input.goalId,
              harnessSessionId: input.harnessSessionId,
              harnessInstanceId: input.harnessInstanceId,
              providerId: input.providerId,
              modelId: input.modelId,
              budget: input.budget,
              startedBy: input.startedBy ?? null,
              startedFor: input.startedFor ?? [],
              // Provenance, and said to be provenance: see
              // {@link RoundAuthority.startedAtSequence}. A reader must not take it for
              // the state the round saw.
              startedAtSequence,
            },
            recordedAt: now,
          });
          return {
            roundId: input.roundId,
            writeFence: 0,
            startedAtSequence,
          } satisfies RoundAuthority;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const selectRunningRoundOfGoal = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (goalId) =>
      sql`SELECT id FROM planner_rounds
          WHERE goal_id = ${goalId} AND status = 'running'
          ORDER BY started_at LIMIT 1`,
  });

  /** One round by id, or `undefined`. Read-only. */
  const loadRound = Effect.fn("ObservationStore.loadRound")(function* (
    roundId: string,
  ) {
    const row = yield* roundOrFail(roundId);
    return row === undefined ? undefined : toStoredRound(row);
  });

  const selectRunningRounds = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RoundRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${roundColumns} FROM planner_rounds
         WHERE status = 'running'
         ORDER BY started_at, id`,
        [],
      ),
  });

  /**
   * Rounds a process left `running`. The startup sweep's entry point for rounds.
   *
   * **Narrower than {@link unsettledAttempts}, deliberately, and the asymmetry is a
   * consequence rather than an oversight.** That one also reads `uncertain`, because
   * `recordRecovery` lets a later definite answer *refine* an `uncertain` attempt and a
   * sweep that read only `running` could never deliver one. A round has no such path:
   * {@link settleRound} is guarded to `status = 'running'`, there is no
   * `round_recoveries` table and nothing is allowed to move a round that has already left
   * `running`. So an `uncertain` round is final here, and reading it would be reading rows
   * the sweep could do nothing with.
   *
   * What that costs is worth stating: a round swept to `uncertain` while the harness was
   * unreachable stays `uncertain` even if the harness could answer a minute later. Its
   * authority is already gone — the fence has moved and the goal is free for another round
   * — so the cost is a less precise record and never a blocked goal.
   */
  const roundsLeftRunning = Effect.fn("ObservationStore.roundsLeftRunning")(
    function* () {
      const rows = yield* selectRunningRounds().pipe(
        Effect.mapError(lift("planner_rounds", "status:running")),
      );
      return rows.map(toStoredRound);
    },
  );

  /**
   * Points a round's row at the session the harness actually created.
   *
   * {@link bindSessionToAttempt}'s counterpart, for the same window and with the same
   * reasoning: the plan supervisor mints the session id and writes it into the round row
   * *before* the session exists, so a process that died in between leaves a row naming a
   * session that was never created — which the sweep handles by asking and being told
   * `missing` — rather than a live session no row points at. This is the repair for the
   * one case that breaks: a harness that ignores the id it was handed. Both real drivers
   * were measured to honour it, and a row naming a session nobody has would be worse than
   * a rebind plus a warning.
   */
  const bindSessionToRound = Effect.fn("ObservationStore.bindSessionToRound")(
    function* (roundId: string, harnessSessionId: string) {
      yield* sql`UPDATE planner_rounds SET harness_session_id = ${harnessSessionId}
        WHERE id = ${roundId}`.pipe(Effect.mapError(asDatabaseError("query")));
      return harnessSessionId;
    },
  );

  /**
   * The last round before this one that counted (goal-loop slice 6c): one that found nothing
   * new while work was in flight, and one that was refused or could not be checked (round
   * fallback1), are passed over, neither counting nor resetting.
   */
  const lastCountedRound = (before: typeof RoundRow.Type) =>
    sql<{
      nothing_new: number | null;
      nothing_new_streak: number;
      ended_at_sequence: number | null;
    }>`SELECT nothing_new, nothing_new_streak, ended_at_sequence
          FROM planner_rounds
         WHERE goal_id = ${before.goal_id} AND id <> ${before.id}
           AND status <> 'running' AND nothing_new_in_flight = 0
           AND stopped IS NULL AND not_checked = 0
           AND (started_at < ${before.started_at}
                OR (started_at = ${before.started_at} AND id < ${before.id}))
         ORDER BY started_at DESC, id DESC LIMIT 1`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
      Effect.map((rows) => rows[0]),
    );

  /**
   * Whether a settling round found nothing new, and the streak it extends (goal-loop slice 4a).
   *
   * Nothing new: the round **settled** (not stopped, not uncertain), it ran a chain, **no stage
   * drafted** and the main agent promoted nothing, it recorded `no_useful_next_action`, and —
   * when the round before it found nothing new too — **no observation arrived** under the goal
   * since that round settled. A skipped stage does not change the verdict: a quota-starved or
   * failing stage must not keep a goal from ever finishing. Anything else resets the streak.
   *
   * A round that was refused, or whose agent nobody could check, is neither (round fallback1):
   * it is not known that somebody finished looking, so it carries the streak it found, and
   * the next round reads past it.
   */
  const nothingNewVerdict = (
    before: typeof RoundRow.Type,
    status: RoundTerminalStatus,
    stopped: RoundStop | null,
  ) =>
    Effect.gen(function* () {
      const sequence = yield* sequenceNamed(SEQUENCE_NAME);
      if (before.chain === null)
        return { nothingNew: null, streak: 0, inFlight: false, sequence };
      if (stopped !== null || before.not_checked === 1) {
        const prior = yield* lastCountedRound(before);
        return {
          nothingNew: false,
          streak: prior?.nothing_new === 1 ? prior.nothing_new_streak : 0,
          inFlight: false,
          sequence,
        };
      }
      const drafts = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
            FROM round_drafts WHERE round_id = ${before.id}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
      const promoted = yield* countScopedIntents(
        callerScopeOf({
          _tag: "round",
          targetId: before.target_id,
          roundId: before.id,
        }),
      ).pipe(Effect.mapError(lift("command_receipts", before.id)));
      const base =
        status === "settled" &&
        before.disposition === "no_useful_next_action" &&
        (drafts[0]?.count ?? 0) === 0 &&
        promoted.added === 0;
      if (!base)
        return { nothingNew: false, streak: 0, inFlight: false, sequence };
      const prior = yield* lastCountedRound(before);
      const arrived =
        prior === undefined || prior.nothing_new !== 1
          ? 0
          : ((yield* sql<{ count: number }>`SELECT COUNT(*) AS count
            FROM counted_observations AS observations
            INNER JOIN intents ON intents.id = observations.intent_id
           WHERE intents.goal_id = ${before.goal_id}
             AND observations.sequence > ${prior.ended_at_sequence ?? 0}`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            ))[0]?.count ?? 0);
      // An observation since the last round that counted is something new: it resets,
      // in flight or not (decision 2 keeps the 4a rule; goal port B1).
      if (arrived > 0)
        return { nothingNew: false, streak: 0, inFlight: false, sequence };
      // Nothing new, but an attempt runs, writes its handoff, or an open intent waits to
      // run (decision 2): the round neither counts nor resets. It carries the streak it
      // found, for the Planner tab to show.
      const work = yield* goalLoopOperations.workInFlight(before.goal_id);
      if (isInFlight(work))
        return {
          nothingNew: true,
          streak:
            prior !== undefined && prior.nothing_new === 1
              ? prior.nothing_new_streak
              : 0,
          inFlight: true,
          sequence,
        };
      if (prior === undefined || prior.nothing_new !== 1)
        return { nothingNew: true, streak: 1, inFlight: false, sequence };
      return {
        nothingNew: true,
        streak: prior.nothing_new_streak + 1,
        inFlight: false,
        sequence,
      };
    });

  /**
   * Finishes the goal as `completed_not_met` when this round's streak reaches the round's
   * "End as not met after" (goal-loop slice 4a), credited to the planner, with the main
   * agent's rationale as the reason and the round recorded. A goal already over is left as it
   * is; the planner finishes a goal, it never ends one.
   */
  const finishGoalIfNotMet = (
    before: typeof RoundRow.Type,
    verdict: {
      readonly nothingNew: boolean | null;
      readonly streak: number;
      readonly inFlight: boolean;
    },
  ) =>
    Effect.gen(function* () {
      if (
        before.chain === null ||
        verdict.nothingNew !== true ||
        verdict.inFlight
      )
        return undefined;
      const chain = Option.getOrUndefined(decodeRoundChain(before.chain));
      if (chain === undefined || verdict.streak < chain.endAsNotMetAfter)
        return undefined;
      const now = yield* Clock.currentTimeMillis;
      const ended = yield* Effect.result(
        endGoalWithin(
          {
            callerScope: callerScopeOf({
              _tag: "round",
              targetId: before.target_id,
              roundId: before.id,
            }),
            targetId: before.target_id,
          },
          {
            operationId: `round:${before.id}:not_met`,
            goalId: before.goal_id,
            status: "completed_not_met",
            endedBy: "planner",
            reason: before.disposition_rationale ?? "",
            roundId: before.id,
          },
          now,
        ),
      );
      if (ended._tag === "Success") return "completed_not_met" as const;
      if (ended.failure._tag === "MutationError") {
        // Already over, or not this target's: the round settles either way.
        yield* Effect.logInfo(
          "a round's nothing-new streak did not finish its goal",
          { roundId: before.id, detail: ended.failure.detail },
        );
        return undefined;
      }
      return yield* ended.failure;
    });

  /**
   * Pauses the goal a settling round's agent paused (round savepause1): the end it recorded
   * takes effect now that the round is over, on the path of the operator's Pause. Whether the
   * goal was paused.
   *
   * It takes no effect when the operator came first, since they then know more than the agent
   * did: they stopped the round (Stop round), ended the goal, paused it, or paused and resumed
   * it while the round ran. Nor on the word of an agent a safety filter stopped, whose end
   * counts for nothing (round fallback1). A server that stopped between the two writes is no
   * such case: its startup sweep settles the round here, and the goal pauses then.
   */
  const pauseGoalOf = Effect.fnUntraced(function* (
    round: typeof RoundRow.Type,
    settledBy: RoundSettler,
    stop: RoundStop | null,
    now: number,
  ) {
    if (
      round.disposition !== "goal_paused" ||
      round.pause_agent === null ||
      stop !== null ||
      (settledBy._tag === "supervisor" && settledBy.stoppedByOperator === true)
    )
      return false;
    const goal = (yield* sql<{
      status: GoalStatus;
      status_changed_at: number | null;
    }>`SELECT status, status_changed_at FROM goals WHERE id = ${round.goal_id}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    ))[0];
    if (
      goal === undefined ||
      goal.status !== "running" ||
      (goal.status_changed_at ?? 0) > round.started_at
    )
      return false;
    return (yield* changeGoalPausedWithin(
      {
        targetId: round.target_id,
        callerScope: callerScopeOf(
          round.pause_agent === "butler"
            ? {
                _tag: "butler",
                targetId: round.target_id,
                roundId: round.id,
              }
            : {
                _tag: "round",
                targetId: round.target_id,
                roundId: round.id,
                ...(round.pause_agent === "fallback"
                  ? { fallback: true as const }
                  : {}),
              },
        ),
      },
      round.goal_id,
      {
        _tag: "planner",
        roundId: round.id,
        agent: round.pause_agent,
        reason: round.disposition_rationale ?? "",
        constraintId: round.pause_constraint_id,
      },
      now,
    ).pipe(
      // The goal is this target's and running, read in this transaction: nothing to refuse.
      Effect.catchTag("MutationError", Effect.die),
    )).changed;
  });

  /**
   * Pauses a goal in YOLO mode whose last {@link STOPS_BEFORE_PAUSE} rounds were each stopped,
   * by a safety filter or by the agents' own refusal, this one the last (round yolo1). Nobody
   * is there to look, and another round would meet the same. A round the operator stopped,
   * or one that failed, says nothing either way and is passed over; a Resume, and YOLO going
   * on, start the count anew.
   */
  const pauseAfterStops = Effect.fnUntraced(function* (
    round: typeof RoundRow.Type,
    stop: RoundStop | null,
    now: number,
  ) {
    if (stop === null) return false;
    const yolo = yield* yoloOperations.yoloOf(round.goal_id);
    if (yolo === undefined) return false;
    const from = Math.max(
      yolo.since,
      (yield* goalPauseOperations.lastResumedAt(round.goal_id)) ?? 0,
    );
    const last = yield* sql<{ stopped: string | null }>`SELECT stopped
        FROM planner_rounds
        WHERE goal_id = ${round.goal_id} AND started_at >= ${from}
          AND status = 'settled'
        ORDER BY started_at DESC, id DESC LIMIT ${STOPS_BEFORE_PAUSE}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    if (
      last.length < STOPS_BEFORE_PAUSE ||
      last.some((each) => each.stopped === null)
    )
      return false;
    const goal = (yield* sql<{ status: GoalStatus }>`SELECT status FROM goals
        WHERE id = ${round.goal_id}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    ))[0];
    if (goal?.status !== "running") return false;
    return (yield* changeGoalPausedWithin(
      {
        targetId: round.target_id,
        callerScope: operatorScope(round.target_id),
      },
      round.goal_id,
      {
        _tag: "bit",
        roundId: round.id,
        reason: stopsWords(stop),
      },
      now,
    ).pipe(Effect.catchTag("MutationError", Effect.die))).changed;
  });

  /**
   * Records the round's terminal status.
   *
   * Guarded to `status = 'running'`, exactly as {@link settleAttempt} is and for the same
   * reason: a round settling itself must not overwrite what a recovery sweep already
   * decided about it. `changed: false` says this call wrote nothing, and `effective` says
   * what the row holds instead.
   *
   * The disposition is **not** touched here. A round that recorded one keeps it, and a
   * round that recorded none settles with `disposition` still null — which is the honest
   * record of a round that was interrupted or could not say what it concluded. Writing a
   * disposition at settlement would be the host inventing the planner's answer. It is
   * carried into the event as a fact about the row, so a reader of the log alone can tell
   * a round that concluded something from one that did not.
   *
   * **`plan.round.settled` is appended only when the status actually moved**, which is
   * {@link settleAttempt}'s rule and the property that makes the log trustworthy: an event
   * with no domain change behind it would say something happened twice.
   *
   * `settledBy` is a parameter rather than a constant because this one function has two
   * callers that mean different things — the supervisor that watched the round, and the
   * startup sweep that found the row a dead process left. `settleAttempt` hard-codes
   * `"supervisor"` and the sweep writes its own event through `recordRecovery`; a round has
   * no `recordRecovery`, no `round_recoveries` table and no refinement path, so the one
   * place the distinction can live is here. Required rather than defaulted: a default would
   * make a sweep that forgot to say so file itself as a supervisor. It is tagged, so a
   * sweep also cannot forget to record *what the harness said*; see {@link RoundSettler}.
   */
  const settleRound = Effect.fn("ObservationStore.settleRound")(function* (
    roundId: string,
    requested: RoundTerminalStatus,
    settledBy: RoundSettler,
  ) {
    const endedAt = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* roundOrFail(roundId);
          if (before === undefined) {
            return {
              requested,
              effective: undefined,
              changed: false,
            } satisfies RoundSettlement;
          }
          if (before.status !== "running") {
            return {
              requested,
              effective: before.status,
              changed: false,
            } satisfies RoundSettlement;
          }
          // Whether a refusal ended it (round fallback1). An operator's Stop round and
          // a server that died say something else, and win. A supervisor's `uncertain` — the
          // harness reported an error — is not uncertain once bit saw what the error was.
          const stop =
            requested === "settled" ||
            (requested === "uncertain" && settledBy._tag === "supervisor")
              ? roundStopOf(yield* chainOperations.roundStages(roundId))
              : null;
          const status = stop === null ? requested : "settled";
          yield* sql`UPDATE planner_rounds
              SET status = ${status}, ended_at = ${endedAt},
                  stopped = ${stop === null ? null : encodeRoundStop(stop)}
            WHERE id = ${roundId} AND status = 'running'`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          yield* chainOperations.closeOpenStages(
            roundId,
            endedAt,
            ...(settledBy._tag === "recovery" ? [STAGE_STOPPED_BY_SERVER] : []),
          );
          const verdict = yield* nothingNewVerdict(before, status, stop);
          yield* sql`UPDATE planner_rounds
              SET nothing_new = ${verdict.nothingNew === null ? null : verdict.nothingNew ? 1 : 0},
                  nothing_new_streak = ${verdict.streak},
                  nothing_new_in_flight = ${verdict.inFlight ? 1 : 0},
                  ended_at_sequence = ${verdict.sequence}
            WHERE id = ${roundId}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          const finishedGoal = yield* finishGoalIfNotMet(before, verdict);
          yield* appendRoundEvent({
            kind: "plan.round.settled",
            targetId: before.target_id,
            roundId,
            operation: "settle_round",
            payload: {
              roundId,
              goalId: before.goal_id,
              harnessSessionId: before.harness_session_id,
              status,
              priorStatus: before.status,
              settledBy: settledBy._tag,
              // What the harness said, when the settler asked one. Null for a supervisor's
              // own settlement, which is an honest absence rather than a missing field:
              // see {@link RoundSettler}.
              observed:
                settledBy._tag === "recovery" ? settledBy.observed : null,
              // The row's own disposition, untouched by this write. Null is the honest
              // record of a round that never said what it concluded.
              disposition: before.disposition,
              nothingNew: verdict.nothingNew,
              nothingNewStreak: verdict.streak,
              nothingNewInFlight: verdict.inFlight,
              ...(before.not_checked === 1 ? { notChecked: true } : {}),
              ...(stop === null ? {} : { stopped: stop }),
            },
            recordedAt: endedAt,
          });
          const pausedGoal =
            (yield* pauseGoalOf(before, settledBy, stop, endedAt)) ||
            (yield* pauseAfterStops(before, stop, endedAt));
          return {
            requested,
            effective: status,
            changed: true,
            finishedGoal,
            ...(pausedGoal ? { pausedGoal } : {}),
          } satisfies RoundSettlement;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Supersedes a round's write authority, returning the fence it now carries.
   *
   * The durable half of revoking a round credential, and the reason the column exists
   * (ruling 5 of the slice brief): `McpCredentials.revokeRound` forgets the grants *this*
   * process is holding, and this makes a credential minted before a restart unusable
   * after one. Both are needed because they cover different windows, which is the
   * argument `revokeAttempt` already makes for attempts.
   *
   * `undefined` for a round that does not exist: there is no authority to supersede, and
   * inventing a fence for a missing row would be reporting work that did not happen.
   * Separate from {@link settleRound} on purpose — a sweep that cannot tell how a round
   * ended still has to stop its credential, and settling it would be claiming to know.
   */
  const supersedeRound = Effect.fn("ObservationStore.supersedeRound")(
    function* (roundId: string) {
      const bumped = yield* sql<{
        write_fence: number;
      }>`UPDATE planner_rounds SET write_fence = write_fence + 1
          WHERE id = ${roundId}
          RETURNING write_fence`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
      return bumped[0]?.write_fence;
    },
  );

  /**
   * The basis of a planner's close, checked (round goaldef; UAT item 5), inside the caller's
   * transaction. `undefined` for a goal that is already over: the round's conclusion is
   * recorded as before and ends nothing, so there is nothing to check it against.
   *
   * **Met** (`objective_met`). Every finding named must be an accepted (not withdrawn)
   * finding of this goal, and every observation cited must be the goal's own.
   * - A goal that ends on a finding closes only on an accepted finding, named.
   * - A knowledge goal names its findings, or says "no finding" with the reason.
   * - With a positive criterion set, the close cites evidence for it: findings or
   *   observations.
   *
   * **Ruled out.** The observations cited are the goal's own and negative; no intent of the
   * goal is open or claimed; no positive of the goal is unsettled (its triage running, or
   * pending on the operator).
   *
   * bit does not judge the criteria's text: the criterion is stamped on the basis as it
   * stood, and whether the evidence satisfies it is the planner's rationale.
   */
  const closeBasisOrRefuse = (
    goalId: string,
    disposition: "objective_met" | "ruled_out",
    close: RoundCloseInput,
  ) =>
    Effect.gen(function* () {
      const inTx = Effect.mapError(asDatabaseError("transaction"));
      const goal = (yield* sql<{
        status: GoalStatus;
        ends_on_finding: number;
        positive_criterion: string | null;
        negative_criterion: string | null;
      }>`SELECT status, ends_on_finding, positive_criterion, negative_criterion
           FROM goals WHERE id = ${goalId}`.pipe(inTx))[0];
      if (goal === undefined || !goalIsOpen(goal.status)) return undefined;
      const refuse = (reason: GoalCloseRefused["reason"], detail: string) =>
        new GoalCloseRefused({
          reason,
          detail: `${CLOSE_NOT_RECORDED}: ${detail}`,
        });
      const findingIds = [...new Set(close.findingIds ?? [])];
      const observationIds = [...new Set(close.observationIds ?? [])];
      // Each cited observation, as this goal holds it; null for one it does not. Read
      // through the counted view, as every read of observations is: one a check dismissed
      // is no evidence for a close.
      const cited = yield* Effect.forEach(observationIds, (observationId) =>
        sql<{ outcome: string }>`SELECT observations.outcome AS outcome
             FROM counted_observations AS observations
             INNER JOIN intents ON intents.id = observations.intent_id
            WHERE observations.id = ${observationId}
              AND intents.goal_id = ${goalId}`.pipe(
          inTx,
          Effect.map((rows) => ({
            observationId,
            outcome: rows[0]?.outcome ?? null,
          })),
        ),
      );
      const notOwn = cited.filter((each) => each.outcome === null);
      if (notOwn.length > 0) {
        return yield* refuse(
          "close_basis",
          `observation_ids names ${notOwn.map((each) => each.observationId).join(", ")}, which ${notOwn.length === 1 ? "is not an observation" : "are not observations"} of this goal. Cite this goal's own observations by their ids; one that was dismissed does not count.`,
        );
      }

      // One bit gave up checking supports no close (round yolo1).
      const unchecked =
        observationIds.length === 0
          ? []
          : yield* sql<{ id: string }>`SELECT observations.id AS id
               FROM counted_observations AS observations
              WHERE observations.id IN ${sql.in(observationIds)}
                AND ${sql.literal(UNCHECKED_OBSERVATION_SQL("observations.id"))}`.pipe(
              inTx,
            );
      if (unchecked.length > 0) {
        return yield* refuse(
          "close_basis",
          `observation_ids names ${unchecked.map((each) => each.id).join(", ")}, which ${unchecked.length === 1 ? "is an unchecked positive" : "are unchecked positives"}: bit could not check ${unchecked.length === 1 ? "it" : "them"}, so no close rests on ${unchecked.length === 1 ? "it" : "them"}. Cite what was checked, or open an intent that tests the claim again.`,
        );
      }

      // What a refused worker recorded is no answer (round workerfb1).
      const refused =
        observationIds.length === 0
          ? []
          : yield* sql<{ id: string }>`SELECT observations.id AS id
               FROM counted_observations AS observations
              WHERE observations.id IN ${sql.in(observationIds)}
                AND ${REFUSED_OBSERVATION("observations")}`.pipe(inTx);
      if (refused.length > 0) {
        return yield* refuse(
          "close_basis",
          `observation_ids names ${refused.map((each) => each.id).join(", ")}, recorded by a worker whose model refused part of the work: what it did not find is no answer, so no close rests on it. Cite what other workers recorded, or open an intent that asks the question again.`,
        );
      }

      if (disposition === "ruled_out") {
        if (observationIds.length === 0) {
          return yield* refuse(
            "close_basis",
            "a ruled-out close rests on the negative observations it cites, and observation_ids is empty. Name the goal's negative observations that rule the objective out.",
          );
        }
        const notNegative = cited.filter((each) => each.outcome !== "negative");
        if (notNegative.length > 0) {
          return yield* refuse(
            "close_basis",
            `a ruled-out close cites negative observations only, and ${notNegative.map((each) => `${each.observationId} is ${each.outcome ?? "unknown"}`).join(", ")}. Cite the negative ones; a positive of this goal is a reason not to rule it out.`,
          );
        }
        const open = yield* sql<{
          id: string;
          status: string;
        }>`SELECT id, status
             FROM intents
            WHERE goal_id = ${goalId} AND status IN ('open', 'claimed')
            ORDER BY created_at, id`.pipe(inTx);
        if (open.length > 0) {
          return yield* refuse(
            "open_work",
            `${String(open.length)} intent${open.length === 1 ? "" : "s"} of this goal ${open.length === 1 ? "is" : "are"} still open or claimed (${open
              .slice(0, 5)
              .map((each) => `${each.id} ${each.status}`)
              .join(
                ", ",
              )}${open.length > 5 ? ", …" : ""}). A goal is ruled out only once its work has come back: record 'waiting' and say what you wait for.`,
          );
        }
        const unsettled = yield* sql<{
          observation_id: string | null;
          status: string;
          unchecked: number;
        }>`SELECT observation_triage.observation_id AS observation_id,
                  observation_triage.status AS status,
                  observation_triage.unchecked_at IS NOT NULL AS unchecked
             FROM observation_triage
             INNER JOIN intents ON intents.id = observation_triage.intent_id
            WHERE intents.goal_id = ${goalId}
              AND observation_triage.status IN ('running', 'pending')
            ORDER BY observation_triage.created_at`.pipe(inTx);
        if (unsettled.length > 0) {
          return yield* refuse(
            "unsettled_positive",
            `${String(unsettled.length)} positive${unsettled.length === 1 ? "" : "s"} of this goal ${unsettled.length === 1 ? "is" : "are"} not settled (${unsettled
              .slice(0, 5)
              .map((each) =>
                each.status === "pending"
                  ? Number(each.unchecked) === 1
                    ? `${each.observation_id ?? "a positive"}: bit could not check it`
                    : `${each.observation_id ?? "a positive"}: its check waits for the operator`
                  : `${each.observation_id ?? "a positive"}: its check is running`,
              )
              .join(
                "; ",
              )}). A goal with an unsettled positive is not ruled out: ${unsettled.every((each) => Number(each.unchecked) === 1) ? "open an intent that tests that claim again, or, with nothing left to try, record 'no_useful_next_action'" : "record 'waiting'"}.`,
          );
        }
        return {
          kind: "ruled_out",
          findingIds: [],
          observationIds,
          ...(goal.negative_criterion === null
            ? {}
            : { criterion: goal.negative_criterion }),
        } satisfies GoalEndBasis;
      }

      const accepted = (yield* sql<{ id: string }>`SELECT id FROM findings
            WHERE source_goal_id = ${goalId} AND withdrawn_at IS NULL
            ORDER BY number`.pipe(inTx)).map((row) => row.id);
      const notAccepted = findingIds.filter((id) => !accepted.includes(id));
      if (notAccepted.length > 0) {
        return yield* refuse(
          "close_basis",
          `finding_ids names ${notAccepted.join(", ")}, which ${notAccepted.length === 1 ? "is not an accepted finding" : "are not accepted findings"} of this goal (${accepted.length === 0 ? "it has none" : `its accepted findings: ${accepted.join(", ")}`}).`,
        );
      }
      const endsOnFinding = goal.ends_on_finding === 1;
      if (endsOnFinding && accepted.length === 0) {
        return yield* refuse(
          "no_accepted_finding",
          "this goal ends on a finding, and it has no accepted finding. A positive observation is not a finding. Open a finding intent on the positive with create_finding_intent and record 'waiting'; close the goal met once its finding is accepted (list_findings shows it). If the objective's answer is a confident no, record 'ruled_out' instead.",
        );
      }
      if (endsOnFinding && findingIds.length === 0) {
        return yield* refuse(
          "close_basis",
          `a met close on this goal names the accepted finding it rests on, and finding_ids is empty. Its accepted findings: ${accepted.join(", ")}.`,
        );
      }
      const noFindingReason = (close.noFindingReason ?? "").trim();
      if (!endsOnFinding && findingIds.length === 0 && noFindingReason === "") {
        return yield* refuse(
          "close_basis",
          "every met close states its basis. This is a knowledge goal: name the findings it rests on in finding_ids, or say in no_finding_reason why it is met with no finding.",
        );
      }
      if (
        goal.positive_criterion !== null &&
        findingIds.length === 0 &&
        observationIds.length === 0
      ) {
        return yield* refuse(
          "close_basis",
          `this goal says when to end it as a confident positive ("${goal.positive_criterion}"), and the close cites no evidence for it. Name the observations that satisfy it in observation_ids.`,
        );
      }
      return {
        kind: findingIds.length > 0 ? "finding" : "no_finding",
        findingIds,
        observationIds,
        ...(findingIds.length === 0 ? { noFindingReason } : {}),
        ...(goal.positive_criterion === null
          ? {}
          : { criterion: goal.positive_criterion }),
      } satisfies GoalEndBasis;
    });

  /**
   * Makes one end the round's: its disposition, and for a close the goal's end, inside the
   * caller's transaction. The basis is checked first, so a refused close changes nothing.
   */
  const concludeRound = Effect.fnUntraced(function* (
    round: {
      readonly roundId: string;
      readonly goalId: string;
      readonly targetId: string;
      readonly callerScope: string;
      /** Whose end it is. */
      readonly agent: PausingAgent;
    },
    end: HeldEnd,
  ) {
    const { disposition, rationale } = end;
    // A close states its basis, and bit checks what it can (round goaldef): before
    // anything is written, so a refused close leaves the round free to answer again.
    const basis =
      disposition === "objective_met" || disposition === "ruled_out"
        ? yield* closeBasisOrRefuse(round.goalId, disposition, end.close)
        : undefined;
    yield* sql`UPDATE planner_rounds
        SET disposition = ${disposition},
            disposition_rationale = ${rationale},
            pause_agent = ${disposition === "goal_paused" ? round.agent : null},
            pause_constraint_id = ${end.constraintId ?? null}
      WHERE id = ${round.roundId} AND status = 'running'`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    if (disposition !== "objective_met" && disposition !== "ruled_out")
      return false;
    const ended = yield* Effect.result(
      endGoalWithin(
        { callerScope: round.callerScope, targetId: round.targetId },
        {
          operationId: `round:${round.roundId}:${disposition}`,
          goalId: round.goalId,
          status:
            disposition === "objective_met"
              ? "completed_met"
              : "completed_not_met",
          endedBy: "planner",
          reason: rationale,
          roundId: round.roundId,
          ...(basis === undefined ? {} : { basis }),
        },
        yield* Clock.currentTimeMillis,
      ),
    );
    if (ended._tag === "Success") return true;
    if (
      ended.failure._tag === "MutationError" &&
      ended.failure.reason === "conflict"
    ) {
      // Already ended, by an operator or by an earlier call. The round's conclusion
      // stands; see {@link recordRoundDisposition}'s header.
      yield* Effect.logInfo(
        "a planner round concluded a close on a goal that was already ended",
        {
          roundId: round.roundId,
          goalId: round.goalId,
          detail: ended.failure.detail,
        },
      );
      return false;
    }
    return yield* ended.failure;
  });

  /**
   * The round an agent is about to end, with its authority checked and no end of that agent
   * recorded yet. `own` is the agent's stage where its end is held until somebody looked at
   * its run (round fallback1): the main agent's or its fallback's, never the butler's.
   */
  const roundOpenForEnd = Effect.fnUntraced(function* (
    caller: RoundCaller | ButlerCaller,
    disposition: RoundDisposition,
  ) {
    const round = yield* checkRoundAuthority(caller);
    const stages = yield* chainOperations.roundStages(caller.roundId);
    const own =
      caller._tag === "round" && holdsEnds(stages)
        ? stages.find(
            (stage) =>
              stage.kind === (caller.fallback === true ? "fallback" : "main"),
          )
        : undefined;
    // What the caller recorded before: a fallback's end replaces the main agent's, which is
    // no earlier answer of its own.
    const recorded =
      own === undefined
        ? round.disposition
        : (own.recordedEnd?.disposition ?? null);
    if (recorded !== null)
      return yield* new MutationError({
        reason: "conflict",
        detail: `round ${caller.roundId} already recorded the disposition '${recorded}'; a round concludes once, so '${disposition}' was NOT recorded`,
      });
    return { round, stages, own };
  });

  /** Holds an end on its agent's stage, or makes it the round's. Whether the goal ended. */
  const takeRoundEnd = Effect.fnUntraced(function* (
    caller: RoundCaller | ButlerCaller,
    own: { readonly stage: number } | undefined,
    end: HeldEnd,
  ) {
    if (own === undefined)
      return yield* concludeRound(
        {
          roundId: caller.roundId,
          goalId: caller.goalId,
          targetId: caller.targetId,
          callerScope: caller.callerScope,
          agent: agentOf(caller),
        },
        end,
      );
    yield* sql`UPDATE round_stages SET recorded_end = ${encodeHeldEnd(end)}
        WHERE round_id = ${caller.roundId} AND stage = ${own.stage}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    return false;
  });

  /**
   * An agent of a round decides one waiting item for the operator (`decide_waiting`, round
   * yolo1), in YOLO mode only. Each decision goes through the function the operator's own
   * button uses, so what that refuses is refused here; the author is the round's agent.
   *
   * | Item | Decisions |
   * | --- | --- |
   * | a proposed intent, a side-quest | `run` approves it, `decline` rejects it |
   * | a planner question | `answer` answers it, `decline` dismisses it |
   * | an intent its workers left open, or whose worker's outcome is unknown | `resume` queues its Resume, which the goal loop carries out; `withdraw` rejects it |
   *
   * The round's **fallback** may decide anew what its main agent decided in this same round —
   * it runs because that agent was refused, and a refusal shapes what it decides — with a
   * reason, and only what nothing has been started on since.
   */
  const decideWaiting = Effect.fn("ObservationStore.decideWaiting")(function* (
    caller: CallerContext,
    input: DecideWaitingInput,
  ) {
    const planner = yield* roundCallerOrFail(caller, "decide a waiting item");
    const agent = decidingAgentOf(planner);
    const host: HostContext = {
      callerScope: planner.callerScope,
      targetId: planner.targetId,
    };
    const reason = input.reason.trim();
    const answer = input.answer?.trim() ?? "";
    const nothing = "Nothing was changed.";
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const made = yield* yoloOperations.decisionByOperation(
            planner.callerScope,
            input.operationId,
          );
          if (made !== undefined) {
            if (
              made.subject_id !== input.itemId ||
              made.decision !== input.decision ||
              made.reason !== reason ||
              (made.answer ?? "") !== answer
            )
              return yield* new YoloWriteRefused({
                reason: "conflict",
                detail: `operation ${input.operationId} already decided another item, or this one otherwise; use a new operation_id for a new decision. ${nothing}`,
              });
            return {
              itemId: input.itemId,
              decision: input.decision,
              replayed: true,
            };
          }
          yield* checkRoundAuthority(planner);
          yield* goalStillOpen(planner, "decide");
          if (!(yield* decidesForOperator(planner)))
            return yield* new YoloWriteRefused({
              reason: "not_in_yolo",
              detail: `the operator turned YOLO mode off, so what waits is theirs to decide again. ${nothing} Leave the waiting items as they are and go on with your round.`,
            });
          if (reason === "" || reason.length > DECISION_REASON_MAX)
            return yield* new YoloWriteRefused({
              reason: "reason_missing",
              detail: `${reason === "" ? "reason is empty" : `the reason has ${String(reason.length)} characters, and ${String(DECISION_REASON_MAX)} fit`}. The operator reads it later, in a list of what was decided for them: say in one or two sentences why. ${nothing}`,
            });
          const waiting = (yield* yoloOperations.waitingItems(
            planner.goalId,
          )).find((item) => item.itemId === input.itemId);
          const last = yield* yoloOperations.lastDecisionOn(
            planner.goalId,
            input.itemId,
          );
          // The fallback on what its own round's main agent decided.
          const anew =
            waiting === undefined &&
            planner.fallback === true &&
            last?.agent === "main" &&
            last.round_id === planner.roundId &&
            last.overruled_at === null
              ? last
              : undefined;
          const kind =
            waiting?.kind ??
            (anew !== undefined && plannerDecides(anew.kind)
              ? anew.kind
              : undefined);
          if (kind === undefined)
            return yield* new YoloWriteRefused({
              reason: "not_waiting",
              detail:
                last === undefined
                  ? `nothing with item_id ${input.itemId} waits for a decision. Copy the id from WAITING FOR YOUR DECISION in your briefing; an item the operator settled meanwhile is off that list. ${nothing}`
                  : last.overruled_at !== null
                    ? `the operator has decided ${input.itemId} themselves since, and that stands. ${nothing}`
                    : (yield* yoloOperations.leftToOperator(
                          planner.goalId,
                          input.itemId,
                        ))
                      ? `the last ${String(FRUITLESS_WORKERS_MAX)} workers of ${input.itemId} recorded nothing, so it now waits for the operator. ${nothing} Plan the rest of the goal without it.`
                      : `${input.itemId} was already decided: "${last.decision}", by ${last.round_id === planner.roundId ? "an agent of this round" : "an earlier round"}. ${nothing}`,
            });
          const takes = WAITING_DECISIONS[kind];
          if (!takes.includes(input.decision))
            return yield* new YoloWriteRefused({
              reason: "wrong_decision",
              detail: `${input.itemId} is ${WAITING_KIND_WORDS[kind]}, which takes ${takes.map((each) => `"${each}"`).join(" or ")}, not "${input.decision}". ${nothing}`,
            });
          if ((input.decision === "answer") !== (answer !== ""))
            return yield* new YoloWriteRefused({
              reason: "answer",
              detail:
                input.decision === "answer"
                  ? `answer is empty: "answer" gives the question an answer to work with. Write the answer you will act on in answer, and in reason what you assumed. ${nothing}`
                  : `answer goes with the decision "answer" alone. ${nothing}`,
            });
          if (answer.length > DECIDED_ANSWER_MAX)
            return yield* new YoloWriteRefused({
              reason: "answer",
              detail: `the answer has ${String(answer.length)} characters, and ${String(DECIDED_ANSWER_MAX)} fit. ${nothing}`,
            });
          const now = yield* Clock.currentTimeMillis;
          if (anew !== undefined) {
            if (anew.decision === input.decision && input.decision !== "answer")
              return yield* new YoloWriteRefused({
                reason: "already_decided",
                detail: `the main agent already decided "${anew.decision}" for ${input.itemId}, and that stands; there is nothing to change. ${nothing}`,
              });
            const standing =
              kind === "planner_question"
                ? undefined
                : yield* intentStanding(input.itemId);
            if (
              standing !== undefined &&
              standing.status !== "rejected" &&
              !(
                standing.status === "open" &&
                [
                  "intent.added",
                  "intent.approved",
                  "intent.reopened",
                  RESUME_QUEUED_KIND,
                ].includes(standing.last_kind ?? "intent.added")
              )
            )
              return yield* new YoloWriteRefused({
                reason: "already_started",
                detail: `the main agent decided "${anew.decision}" for ${input.itemId}, and it has started since, so that stays. ${nothing}`,
              });
            yield* yoloOperations.replaceDecision(anew.id, now);
          }
          const reject = rejectIntent(
            host,
            {
              operationId: `decide:${input.operationId}`,
              intentId: input.itemId,
              reason,
            },
            { agent, roundId: planner.roundId },
          );
          switch (input.decision) {
            case "run":
              yield* anew === undefined
                ? approveIntent(host, input.itemId)
                : reopenIntent(host, input.itemId);
              break;
            case "decline":
              yield* kind === "planner_question"
                ? channelOperations.dismissQuestion({
                    targetId: planner.targetId,
                    goalId: planner.goalId,
                    questionId: input.itemId,
                    callerScope: planner.callerScope,
                    ...(anew === undefined ? {} : { answered: true as const }),
                  })
                : reject;
              break;
            case "withdraw":
              yield* reject;
              break;
            case "answer":
              yield* channelOperations.answerForOperator(
                {
                  ...host,
                  goalId: planner.goalId,
                  roundId: planner.roundId,
                  agent,
                },
                {
                  operationId: input.operationId,
                  questionId: input.itemId,
                  answer,
                },
              );
              break;
            case "resume":
              if (anew !== undefined) yield* reopenIntent(host, input.itemId);
              yield* queueResume(planner, input.itemId, now);
              break;
          }
          yield* yoloOperations.recordDecision({
            goalId: planner.goalId,
            targetId: planner.targetId,
            roundId: planner.roundId,
            agent,
            kind,
            subjectId: input.itemId,
            intentId: kind === "planner_question" ? null : input.itemId,
            decision: input.decision,
            reason,
            ...(input.decision === "answer" ? { answer } : {}),
            callerScope: planner.callerScope,
            operationId: input.operationId,
            at: now,
          });
          return {
            itemId: input.itemId,
            decision: input.decision,
            replayed: false,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * What a round still has to decide for the operator (round yolo1): what waits now and was
   * waiting when it was briefed. What began to wait since is the next round's.
   */
  const roundWaitingItems = Effect.fnUntraced(function* (roundId: string) {
    const round = (yield* sql<{ goal_id: string; at: number }>`SELECT goal_id,
        COALESCE(briefed_at, started_at) AS at FROM planner_rounds
        WHERE id = ${roundId}`.pipe(
      Effect.mapError(asDatabaseError("query")),
    ))[0];
    return round === undefined
      ? []
      : yield* yoloOperations.waitingItems(round.goal_id, Number(round.at));
  });

  /**
   * Queues a Resume (`intent.resume_queued`), in the caller's transaction: the goal loop
   * carries it out as it does one a pause held, under the same caps, also after a restart. It
   * goes on from the newest attempt, at that worker's place in the chain — or at the first
   * worker, when the chain had run through to its end.
   */
  const queueResume = Effect.fnUntraced(function* (
    planner: RoundCaller,
    intentId: string,
    now: number,
  ) {
    const newest = (yield* sql<{ id: string; chain_index: number | null }>`
        SELECT id, chain_index FROM attempts
          WHERE intent_id = ${intentId} AND start_refusal IS NULL
            AND status <> 'running'
          ORDER BY started_at DESC, id DESC LIMIT 1`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    ))[0];
    const through = ENDED_WITHOUT_ANSWER.includes(
      (yield* intentStanding(intentId))?.last_kind ?? "",
    );
    yield* appendEvent({
      kind: RESUME_QUEUED_KIND,
      targetId: planner.targetId,
      callerScope: planner.callerScope,
      intentId: null,
      attemptId: null,
      operation: "decide_waiting",
      operationId: null,
      subjectId: intentId,
      payload: {
        intentId,
        goalId: planner.goalId,
        roundId: planner.roundId,
        ...(newest === undefined
          ? {}
          : {
              resumeFrom: newest.id,
              workerIndex: through ? 0 : (newest.chain_index ?? 0),
            }),
      },
      recordedAt: now,
    });
  });

  /**
   * Records that an agent that plans the goal pauses it (round savepause1): the store half of
   * `pause_goal`, for a round's main agent, its fallback and its butler. It is an end of the
   * round like {@link recordRoundDisposition}'s five and in place of one, held like them in a
   * round with a fallback; the goal pauses when the round is over ({@link pauseGoalOf}). The
   * butler's is never held: nobody looks at a butler's run, and no main agent follows it.
   *
   * The round's notes may be unresolved: each waits for the next round, which the operator
   * starts by resuming the goal.
   */
  const recordRoundPause = Effect.fn("ObservationStore.recordRoundPause")(
    function* (
      caller: CallerContext,
      input: { readonly reason: string; readonly constraintId: string | null },
    ) {
      if (caller._tag !== "round" && caller._tag !== "butler")
        return yield* new MutationError({
          reason: "unauthorized",
          detail: `${describeCaller(caller)} may not pause a goal: only the agents that plan it may, and nothing was recorded`,
        });
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const { own } = yield* roundOpenForEnd(caller, "goal_paused");
            const pause = yield* goalPauseOperations.checkedPause(
              caller.targetId,
              input,
            );
            yield* takeRoundEnd(caller, own, {
              ...heldEndOf("goal_paused", pause.reason, {}),
              ...(pause.constraintId === null
                ? {}
                : { constraintId: pause.constraintId }),
            });
            return { roundId: caller.roundId, held: own !== undefined };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : // Only a close is refused, and a pause closes nothing.
                error._tag === "GoalCloseRefused"
                ? new MutationError({ reason: "invalid", detail: error.detail })
                : error,
          ),
        );
    },
  );

  /**
   * Records what one planner round concluded, under the round's own authority.
   *
   * The store half of `record_round_disposition`. A round credential can write this, and
   * an attempt or goal credential cannot.
   *
   * Two refusals beyond the authority path's own:
   *
   * - A round that already recorded a disposition is refused as a `conflict` naming it. A
   *   round concludes once; letting a second call overwrite the first would make the
   *   column the planner's latest opinion rather than the round's answer.
   * - The authority path refuses a settled round (`stale`) and a round of another goal
   *   (`unauthorized`), so a late call from a round that has already been swept records
   *   nothing.
   *
   * **A round whose budget is spent may still record a disposition**, and nothing here has
   * to do anything for that to be true: the budget lives on the intent-creation path alone
   * (`RoundIntentRefused.budget_spent`), and this write consults it nowhere. Said plainly
   * because it is a requirement, and a requirement satisfied by an absence is one a later
   * change can break without noticing.
   *
   * No receipt key, unlike `addIntent` and `record_observation`. A disposition is
   * idempotent by its own rule — the second call is a conflict whether it is a retry or a
   * change of mind — so a receipt would add a second answer to a question the row already
   * answers. Re-confirmed now that the tool exists: the tool has no `operation_id` field,
   * so there is no retry key a planner could think it had.
   *
   * ## `objective_met` ends the goal, in this transaction
   *
   * The spec's decision 8: a goal ends when the planner records that the objective is met
   * or when the operator ends it. So this call does both writes or neither —
   * {@link endGoalWithin} runs inside the same transaction, with `endedBy: "planner"` and
   * the planner's own rationale as the reason. Two transactions would leave a window where
   * the round says `objective_met` and the goal is still taking work, and a failure in the
   * second would make that window permanent.
   *
   * The operation id handed to the ending is **derived**, not minted:
   * `round:<roundId>:objective_met`. A round concludes once, so there is one such ending
   * per round by construction, and deriving it means a retry that somehow reached the
   * ending twice replays its receipt rather than conflicting on it.
   *
   * A goal that is **already ended** is not a failure here. `endGoalWithin` refuses it as
   * a `conflict`, and that refusal is swallowed deliberately: the planner's conclusion
   * about the goal is true whether or not an operator got there first, and failing the
   * disposition would discard the round's answer over a race the planner cannot see. What
   * is not swallowed is anything else the ending fails with — those roll the whole
   * transaction back, so the disposition is not recorded either.
   *
   * ## With a fallback main agent the end is held (round fallback1)
   *
   * Where the goal names a fallback, the main agent's call and the fallback's pass the same
   * checks and are stored on the agent's own stage (`recorded_end`); the goal stays as it is.
   * An end takes effect when its agent was found not refused, or could not be looked at
   * ({@link recordStageCheck}). So the fallback's replaces the main agent's, and a goal never
   * ends on the word of an agent that was refused.
   */
  const recordRoundDisposition = Effect.fn(
    "ObservationStore.recordRoundDisposition",
  )(function* (
    caller: CallerContext,
    disposition: PlannedDisposition,
    rationale: string,
    close: RoundCloseInput = {},
  ) {
    const planner = yield* roundCallerOrFail(
      caller,
      "record a round disposition",
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const { round, stages, own } = yield* roundOpenForEnd(
            planner,
            disposition,
          );
          // Every note this round took is resolved first (goal-loop slice 4b): the round's
          // answer to the operator's notes is part of its answer.
          //
          // Except in a round whose butler did not finish (surface tree ST3b-1, fix round
          // 1): the main agent cannot carry out a note that asks for running work to
          // change, so it is told to leave such a note, and the note stays `waiting` for
          // the next round's butler. Requiring it resolved would force a decline of an
          // instruction nobody carried out.
          const unresolved = butlerDidNotFinish(stages)
            ? []
            : yield* channelOperations.unresolvedRoundNotes(planner.roundId);
          if (unresolved.length > 0) {
            return yield* new ChannelWriteRefused({
              reason: "notes_unresolved",
              detail: `the disposition was NOT recorded: this round took ${String(unresolved.length)} note(s) from the operator that you have not resolved — ${unresolved.map((note) => `note #${String(note.number)} (note_id ${note.noteId}): "${note.text}"`).join("; ")}. Resolve each with resolve_planner_note — adopted, naming the intents it became, or declined, saying why — then record the disposition again. A note is the operator's idea; declining one with a real reason is a legitimate answer.`,
            });
          }
          // In YOLO mode everything its briefing listed as waiting is decided first (round
          // yolo1). What began to wait since is the next round's; and `goal_paused`, which
          // is no disposition of this tool, is never held up: a pause puts nothing off.
          if (yield* decidesForOperator(planner)) {
            const undecided = yield* roundWaitingItems(planner.roundId);
            if (undecided.length > 0)
              return yield* new ChannelWriteRefused({
                reason: "items_undecided",
                detail: `the disposition was NOT recorded: ${undecided.length === 1 ? "one item still waits" : `${String(undecided.length)} items still wait`} for a decision, and in YOLO mode nobody but you makes it — ${undecided.map(waitingItemWords).join("; ")}. Decide each with decide_waiting, then record the disposition again. When you cannot tell, decline or withdraw it and say why: the operator can undo that later.`,
              });
          }
          // Refused now, while the agent can still answer again; checked once more when
          // it takes effect.
          if (
            own !== undefined &&
            (disposition === "objective_met" || disposition === "ruled_out")
          )
            yield* closeBasisOrRefuse(planner.goalId, disposition, close);
          const goalEnded = yield* takeRoundEnd(
            planner,
            own,
            heldEndOf(disposition, rationale, close),
          );
          // In this transaction, for the reason `addRoundIntent`'s count is in its own:
          // a follow-up read could race a sweep and refuse a call that succeeded.
          const counted = yield* countScopedIntents(planner.callerScope).pipe(
            Effect.mapError(lift("command_receipts", planner.callerScope)),
          );
          return {
            roundId: planner.roundId,
            disposition,
            rationale,
            goalEnded,
            held: own !== undefined,
            budget: round.budget,
            intentsAdded: counted.added,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Writes what was found of an agent that planned a round, once (round fallback1), and in
   * the same transaction lets its end take effect where it stands: `not_refused`, or
   * `not_checked` when no evaluator could say. A close then ends the goal here and not
   * before. After `refused` the end stays on the stage's row, readable, and does nothing.
   *
   * A close that no longer holds (work it rested on was reopened meanwhile) is left as it
   * is and the goal goes on: the check is about the agent, not about its close.
   *
   * The caller has checked the authority: the round runs.
   */
  const writeStageCheck = Effect.fnUntraced(function* (
    round: typeof RoundRow.Type,
    stage: number,
    check: StageCheck,
  ) {
    const found = (yield* chainOperations.roundStages(round.id)).find(
      (each) => each.stage === stage,
    );
    if (
      found === undefined ||
      (found.kind !== "main" && found.kind !== "fallback")
    )
      return yield* new MutationError({
        reason: "invalid",
        detail: `stage ${String(stage)} of round ${round.id} plans no round, so there is nothing to say of it; nothing was recorded`,
      });
    if (found.check !== null)
      return yield* new MutationError({
        reason: "conflict",
        detail: `what was found of this run was already recorded as '${found.check.answer}', and that stands; nothing was changed`,
      });
    if (check.answer === "not_refused" && found.recordedEnd === null)
      return yield* new MutationError({
        reason: "invalid",
        detail:
          "this agent recorded no end for the round, so its run cannot stand; nothing was recorded",
      });
    yield* sql`UPDATE round_stages SET checked = ${encodeStageCheck(check)}
      WHERE round_id = ${round.id} AND stage = ${stage}`.pipe(
      Effect.mapError(asDatabaseError("transaction")),
    );
    if (check.answer === "not_checked")
      yield* sql`UPDATE planner_rounds SET not_checked = 1
        WHERE id = ${round.id}`.pipe(
        Effect.mapError(asDatabaseError("transaction")),
      );
    if (check.answer === "refused" || found.recordedEnd === null) return false;
    const concluded = yield* Effect.result(
      concludeRound(
        {
          roundId: round.id,
          goalId: round.goal_id,
          targetId: round.target_id,
          // The end is that agent's own write.
          callerScope: callerScopeOf({
            _tag: "round",
            targetId: round.target_id,
            roundId: round.id,
            ...(found.kind === "fallback" ? { fallback: true as const } : {}),
          }),
          agent: found.kind,
        },
        found.recordedEnd,
      ),
    );
    if (concluded._tag === "Success") return concluded.success;
    if (concluded.failure._tag !== "GoalCloseRefused")
      return yield* concluded.failure;
    yield* Effect.logWarning(
      "a planner round's close no longer holds, so it takes no effect and the goal goes on",
      { roundId: round.id, stage, detail: concluded.failure.detail },
    );
    return false;
  });

  /**
   * What the supervisor saw itself of an agent that planned a round, or that nobody could
   * look at it: {@link writeStageCheck}. Nothing is written for a round that is over or a
   * stage that has its check, and the answer says so. The startup sweep never calls this, so
   * a server that died before an end was looked at closes no goal.
   */
  const recordStageCheck = Effect.fn("ObservationStore.recordStageCheck")(
    function* (roundId: string, stage: number, check: StageCheck) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const round = yield* roundOrFail(roundId);
            const has = (yield* chainOperations.roundStages(roundId)).find(
              (each) => each.stage === stage,
            )?.check;
            if (
              round === undefined ||
              round.status !== "running" ||
              (has !== null && has !== undefined)
            )
              return { recorded: false, goalEnded: false };
            const goalEnded = yield* writeStageCheck(round, stage, check);
            return { recorded: true, goalEnded };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** The evaluator's one answer, under its own credential: {@link writeStageCheck}. */
  const judgePlanningAgent = Effect.fn("ObservationStore.judgePlanningAgent")(
    function* (
      caller: CallerContext,
      answer:
        | { readonly answer: "not_refused" }
        | {
            readonly answer: "refused";
            readonly words: string;
            readonly quote: string | null;
          },
    ) {
      if (caller._tag !== "evaluator")
        return yield* new MutationError({
          reason: "unauthorized",
          detail: `${describeCaller(caller)} may not say whether an agent that plans a round was refused; nothing was recorded`,
        });
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const round = yield* checkRoundAuthority(caller);
            const goalEnded = yield* writeStageCheck(
              round,
              caller.judges,
              answer.answer === "refused"
                ? { ...answer, by: "model" }
                : { answer: "not_refused", by: null, words: "", quote: null },
            );
            return { goalEnded };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** The worker evaluator's one answer, under its own credential (round workerfb1). */
  const judgeWorker = Effect.fn("ObservationStore.judgeWorker")(function* (
    caller: CallerContext,
    answer:
      | { readonly answer: "not_refused" }
      | {
          readonly answer: "refused";
          readonly words: string;
          readonly quote: string | null;
        },
  ) {
    if (caller._tag !== "worker_evaluator")
      return yield* new MutationError({
        reason: "unauthorized",
        detail: `${describeCaller(caller)} may not say whether a worker's model refused; nothing was recorded`,
      });
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const run = yield* sql<{ id: string }>`SELECT id FROM attempt_checks
              WHERE id = ${caller.runId} AND attempt_id = ${caller.attemptId}
                AND ended_at IS NULL`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          if (run.length === 0)
            return yield* new MutationError({
              reason: "unauthorized",
              detail:
                "this evaluator's run is over, so its answer is no longer taken; nothing was recorded",
            });
          const written = yield* attemptCheckOperations.writeAttemptCheckWithin(
            caller.attemptId,
            answer.answer === "refused"
              ? { ...answer, by: "model" }
              : { answer: "not_refused", by: null, words: "", quote: null },
            caller.callerScope,
          );
          if (!written)
            return yield* new MutationError({
              reason: "conflict",
              detail: `what was found of attempt ${caller.attemptId} was already recorded, and that stands; nothing was changed`,
            });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const selectMainRecords = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      kind: Schema.String,
      subject_id: Schema.String,
      payload: MainRecordPayload,
    }),
    execute: (callerScope) =>
      sql`SELECT kind, subject_id, payload FROM events
          WHERE caller_scope = ${callerScope}
            AND kind IN ('intent.added', 'intent.closed_by_planner', 'plan.order.set',
                         'plan.note.resolved', 'plan.question.asked', 'finding.updated')
          ORDER BY sequence`,
  });

  /**
   * What a round's main agent recorded, oldest first, for its fallback's task (round
   * fallback1): from the events filed under its scope, which every write of its leaves. An
   * intent is given as it stands now.
   */
  const mainAgentRecords = Effect.fn("ObservationStore.mainAgentRecords")(
    function* (round: { readonly targetId: string; readonly roundId: string }) {
      const rows = yield* selectMainRecords(
        callerScopeOf({ _tag: "round", ...round }),
      ).pipe(Effect.mapError(lift("events", round.roundId)));
      const records: MainAgentRecord[] = [];
      for (const { kind, subject_id: id, payload } of rows) {
        const question = payload.question ?? "";
        switch (kind) {
          case "intent.added": {
            const standing = yield* intent(id);
            if (standing !== undefined)
              records.push({
                _tag: "intent",
                intentId: id,
                kind: standing.kind,
                status: standing.status,
                question: standing.question,
              });
            break;
          }
          case "intent.closed_by_planner":
            records.push(
              typeof payload.draftId === "string"
                ? {
                    _tag: "draft_closed",
                    draftId: payload.draftId,
                    question,
                    // Not in the event: on the intent the closed draft became.
                    reason: (yield* intent(id))?.closure?.reason ?? "",
                  }
                : {
                    _tag: "withdrawn",
                    intentId: id,
                    question,
                    reason: payload.reason ?? "",
                  },
            );
            break;
          case "plan.order.set":
            records.push({ _tag: "order", intentIds: payload.intentIds ?? [] });
            break;
          case "plan.note.resolved":
            records.push({
              _tag: "note",
              noteId: id,
              number: payload.number ?? 0,
              outcome: payload.outcome ?? "",
              reason: payload.reason ?? "",
            });
            break;
          case "plan.question.asked":
            records.push({
              _tag: "question",
              number: payload.number ?? 0,
              question,
            });
            break;
          case "finding.updated":
            records.push({
              _tag: "finding",
              findingId: id,
              revision: payload.revision ?? 0,
            });
            break;
        }
      }
      return records;
    },
  );

  /**
   * Every round of one goal, newest first, with how much of its budget it spent.
   *
   * `intentsAdded` comes from {@link countScopedIntents} over each round's own caller
   * scope, which is why it is here rather than on {@link loadRound}: the number is a join
   * against another table and a caller that wanted only the row should not pay for it.
   *
   * Read-only, and the rows rather than what this process is supervising. A row that says
   * `running` is not the same claim as a round in flight — see `RunningRound` in
   * `@bit/contracts` — and the two answers are deliberately two reads.
   */
  const roundsForGoal = Effect.fn("ObservationStore.roundsForGoal")(function* (
    goalId: string,
  ) {
    const rows = yield* selectRoundsForGoal(goalId).pipe(
      Effect.mapError(lift("planner_rounds", goalId)),
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(
        countScopedIntents(
          callerScopeOf({
            _tag: "round",
            targetId: row.target_id,
            roundId: row.id,
          }),
        ).pipe(Effect.mapError(lift("command_receipts", row.id))),
        (counted) => ({
          ...toStoredRound(row),
          intentsAdded: counted.added,
        }),
      ),
    );
  });

  /*
   * One page of a goal's rounds, newest first, with each round's count of created intents
   * (its `add_intent` receipts, the operation all three creation tools record) in the
   * same statement, and how many rounds the goal has (goal port G2, G1 review L4): the
   * Planner tab's list, read every few seconds while a round runs. `roundsForGoal` reads
   * every round and counts per round, which the briefing's round numbering needs and a
   * screen that shows the newest few does not.
   */
  const selectRoundPageForGoal = SqlSchema.findAll({
    Request: Schema.Struct({ goalId: Schema.String, limit: Schema.Finite }),
    Result: Schema.Struct({ ...RoundRow.fields, intents_added: Schema.Int }),
    execute: ({ goalId, limit }) =>
      sql.unsafe(
        `SELECT ${roundColumns},
           (SELECT COUNT(*) FROM command_receipts
             WHERE command_receipts.caller_scope IN (
                     planner_rounds.target_id || '${ROUND_SCOPE_SEGMENT}' || planner_rounds.id,
                     planner_rounds.target_id || '${ROUND_SCOPE_SEGMENT}' || planner_rounds.id
                       || '${FALLBACK_SCOPE_SUFFIX}')
               AND command_receipts.operation = 'add_intent') AS intents_added
         FROM planner_rounds
         WHERE goal_id = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
        [goalId, limit],
      ),
  });
  const countRoundsForGoal = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ total: Schema.Int }),
    execute: (goalId) =>
      sql`SELECT COUNT(*) AS total FROM planner_rounds WHERE goal_id = ${goalId}`,
  });
  const roundPageForGoal = Effect.fn("ObservationStore.roundPageForGoal")(
    function* (goalId: string, limit: number) {
      const rows = yield* selectRoundPageForGoal({ goalId, limit }).pipe(
        Effect.mapError(lift("planner_rounds", goalId)),
      );
      const counted = yield* countRoundsForGoal(goalId).pipe(
        Effect.mapError(lift("planner_rounds", goalId)),
      );
      return {
        rounds: rows.map((row) => ({
          ...toStoredRound(row),
          intentsAdded: row.intents_added,
        })),
        total: counted.total,
      };
    },
  );

  /* ── The goal agent's sessions (goal-loop slice 6a: several per goal) ───── */

  /**
   * A goal's most recently active goal-agent session, if any (`goalSessionStore.ts`).
   *
   * **A hint about somebody else's storage**: the id names a session in the harness's own
   * store, and the credential that made it able to do anything died with the process that
   * minted it. `undefined` means nobody has ever talked to this goal.
   */
  const goalSession = Effect.fn("ObservationStore.goalSession")(function* (
    goalId: string,
  ) {
    const sessions = yield* goalSessionOperations.goalSessionsForGoal(goalId);
    const newest = sessions[0];
    return newest === undefined
      ? undefined
      : {
          goalSessionId: newest.goalSessionId,
          harnessSessionId: newest.harnessSessionId,
          harnessInstanceId: newest.harnessInstanceId,
          model: newest.model,
          modelOptions: newest.modelOptions,
          openedAt: newest.openedAt,
          endedAt: newest.endedAt,
        };
  });

  const upsertConversationTurn = SqlSchema.findOne({
    Request: Schema.Struct({
      harnessSessionId: Schema.String,
      targetId: Schema.String,
      now: Schema.Number,
    }),
    Result: Schema.Struct({ opened_at: Schema.Number }),
    execute: (input) =>
      sql`INSERT INTO conversation_turns (harness_session_id, target_id, opened_at)
          VALUES (${input.harnessSessionId}, ${input.targetId}, ${input.now})
          ON CONFLICT(harness_session_id) DO UPDATE SET
            opened_at = MAX(excluded.opened_at, conversation_turns.opened_at + 1)
          RETURNING opened_at`,
  });

  /**
   * Marks a turn in flight on one conversation's harness session (`0010`): written before
   * a message goes to the harness, so a server that dies the instant after has the mark.
   * Writing it again moves `opened_at` on and changes nothing else.
   *
   * Answers the mark's `opened_at`, which is also its identity: each write for a session
   * moves it strictly on (by a millisecond when two land within one), so a settle that names
   * it takes away this mark and never a later one (goal port P6, P5 review F3).
   */
  const openConversationTurn = Effect.fn(
    "ObservationStore.openConversationTurn",
  )(function* (input: {
    readonly harnessSessionId: string;
    readonly targetId: string;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const row = yield* upsertConversationTurn({ ...input, now }).pipe(
      Effect.mapError(lift("conversation_turns", input.harnessSessionId)),
    );
    return row.opened_at;
  });

  /**
   * Takes a session's turn mark away: it went idle, or nothing more is owed for it.
   *
   * With `openedAtOrBefore`, only a mark written no later than that instant: the restart's sweep of
   * marks it never asked about (P4 review 2, L4) must not take away one a message wrote
   * since the sweep read them.
   *
   * With `openedAt`, only that very mark, as {@link openConversationTurn} answered it: the
   * idle of a turn takes away its own mark and never a follow-up's written since (P5 review
   * F3). The condition is in the statement, so no write can land between a check and the
   * delete.
   */
  const settleConversationTurn = Effect.fn(
    "ObservationStore.settleConversationTurn",
  )(function* (
    harnessSessionId: string,
    options?:
      { readonly openedAtOrBefore: number } | { readonly openedAt: number },
  ) {
    yield* (
      options === undefined
        ? sql`DELETE FROM conversation_turns
        WHERE harness_session_id = ${harnessSessionId}`
        : "openedAt" in options
          ? sql`DELETE FROM conversation_turns
        WHERE harness_session_id = ${harnessSessionId}
          AND opened_at = ${options.openedAt}`
          : sql`DELETE FROM conversation_turns
        WHERE harness_session_id = ${harnessSessionId}
          AND opened_at <= ${options.openedAtOrBefore}`
    ).pipe(Effect.mapError(asDatabaseError("query")));
  });

  const selectOpenConversationTurns = SqlSchema.findAll({
    Request: Schema.Undefined,
    Result: Schema.Struct({ harness_session_id: Schema.String }),
    execute: () => sql`SELECT harness_session_id FROM conversation_turns`,
  });

  /** The harness sessions with a turn marked in flight, for the restart's continuation. */
  const openConversationTurns = Effect.fn(
    "ObservationStore.openConversationTurns",
  )(function* () {
    const rows = yield* selectOpenConversationTurns(undefined).pipe(
      Effect.mapError(lift("conversation_turns", "*")),
    );
    return new Set(
      rows.map((row) => row.harness_session_id),
    ) as ReadonlySet<string>;
  });

  /* ── Two more kinds of session, listed for "Agent sessions" (S8) ───────────── */

  const GoalSessionListRow = Schema.Struct({
    goal_session_id: Schema.String,
    goal_id: Schema.String,
    title: Schema.String,
    /** What waits on the operator in the whole goal, every session's critical actions with it. */
    needs_you: NeedsYouColumn,
    /** This session's own. */
    session_critical_count: Schema.Int,
    harness_session_id: Schema.String,
    harness_instance_id: Schema.NullOr(Schema.String),
    /** `provider/model`, or `NULL` on a row written before `0030`. */
    model: Schema.NullOr(Schema.String),
    opened_at: Schema.Finite,
    last_active_at: Schema.Finite,
    ended_at: Schema.NullOr(Schema.Finite),
    /**
     * The goal's own status, read along the join this already makes (S7): a session on a
     * goal that has ended takes no further turn.
     */
    status: Schema.String,
  });

  const selectGoalSessionsForTarget = SqlSchema.findAll({
    Request: Schema.String,
    Result: GoalSessionListRow,
    execute: (targetId) =>
      sql`SELECT s.id AS goal_session_id, s.goal_id AS goal_id, g.title AS title,
                 ${sql.literal(needsYouSql("g.id"))} AS needs_you,
                 (SELECT COUNT(*) FROM goal_critical_actions c
                   WHERE c.goal_session_id = s.id AND c.state = 'pending')
                   AS session_critical_count,
                 s.harness_session_id AS harness_session_id,
                 s.harness_instance_id AS harness_instance_id,
                 s.model AS model,
                 s.opened_at AS opened_at, s.last_active_at AS last_active_at,
                 s.ended_at AS ended_at, g.status AS status
          FROM goal_sessions s
          JOIN goals g ON g.id = s.goal_id
          WHERE s.target_id = ${targetId}
          ORDER BY s.last_active_at DESC, s.opened_at DESC, s.id DESC`,
  });

  /**
   * The goal-agent sessions a target has opened, most recently active first: several per
   * goal since slice 6a, each its own row on Agent sessions.
   *
   * **An index of the harness's storage, as {@link goalSession} is.** A row says a session
   * was opened, never that one is live.
   */
  const goalSessionsForTarget = Effect.fn(
    "ObservationStore.goalSessionsForTarget",
  )(function* (targetId: string) {
    const rows = yield* selectGoalSessionsForTarget(targetId).pipe(
      Effect.mapError(lift("goal_sessions", targetId)),
    );
    return rows.map((row) => ({
      goalSessionId: row.goal_session_id,
      goalId: row.goal_id,
      goalName: row.title,
      harnessSessionId: row.harness_session_id,
      harnessInstanceId: row.harness_instance_id,
      model: row.model,
      openedAt: row.opened_at,
      lastActiveAt: row.last_active_at,
      endedAt: row.ended_at,
      goalStatus: row.status,
      pendingCritical: row.session_critical_count,
      // The one derivation ({@link goalAttention}), so Agent sessions' Needs you agrees
      // with the Goals list and the goal's own marks.
      attention: goalAttention(row.needs_you),
    }));
  });

  const WorkerSessionListRow = Schema.Struct({
    attempt_id: Schema.String,
    question: Schema.String,
    intent_id: Schema.String,
    goal_id: Schema.String,
    goal_present: Schema.Int,
    goal_title: Schema.NullOr(Schema.String),
    worker_id: Schema.String,
    harness_session_id: Schema.String,
    harness_instance_id: Schema.NullOr(Schema.String),
    provider_id: Schema.String,
    model_id: Schema.String,
    status: Schema.String,
    started_at: Schema.Finite,
    ended_at: Schema.NullOr(Schema.Finite),
  });

  const selectWorkerSessionsForTarget = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, limit: Schema.Int }),
    Result: WorkerSessionListRow,
    execute: ({ targetId, limit }) =>
      sql`SELECT a.id AS attempt_id, i.question AS question,
                 i.id AS intent_id, i.goal_id AS goal_id,
                 (g.id IS NOT NULL) AS goal_present, g.title AS goal_title,
                 a.worker_id AS worker_id,
                 a.harness_session_id AS harness_session_id,
                 a.harness_instance_id AS harness_instance_id,
                 a.provider_id AS provider_id, a.model_id AS model_id,
                 a.status AS status, a.started_at AS started_at, a.ended_at AS ended_at
          FROM attempts a
          JOIN intents i ON i.id = a.intent_id
          LEFT JOIN goals g ON g.id = i.goal_id
          WHERE a.target_id = ${targetId} AND a.harness_session_id IS NOT NULL
          ORDER BY a.started_at DESC, a.id DESC
          LIMIT ${limit}`,
  });

  const selectWorkerSessionCount = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ total: Schema.Finite }),
    execute: (targetId) =>
      sql`SELECT COUNT(*) AS total FROM attempts
          WHERE target_id = ${targetId} AND harness_session_id IS NOT NULL`,
  });

  /**
   * The harness sessions a target's worker attempts have run on, newest first, at most
   * `limit` of them, with how many more there are.
   *
   * **A worker session is an attempt, one for one**: an attempt is prompted once on a session
   * it created, and records which (`harness_session_id`, null until the session exists —
   * those rows are not sessions yet and are not listed). It is the one kind whose rows
   * accumulate with every intent the dispatcher runs, which is why this is bounded and the
   * goal and import reads are not: they grow by an operator's action, this grows by the
   * hunt's.
   */
  const workerSessionsForTarget = Effect.fn(
    "ObservationStore.workerSessionsForTarget",
  )(function* (targetId: string, limit: number) {
    const rows = yield* selectWorkerSessionsForTarget({ targetId, limit }).pipe(
      Effect.mapError(lift("attempts", targetId)),
    );
    const counted = yield* selectWorkerSessionCount(targetId).pipe(
      Effect.mapError(lift("attempts", targetId)),
    );
    return {
      sessions: rows.map((row) => ({
        attemptId: row.attempt_id,
        question: row.question,
        intentId: row.intent_id,
        goalId: row.goal_id,
        goalPresent: row.goal_present === 1,
        goalName: row.goal_title,
        workerId: row.worker_id,
        harnessSessionId: row.harness_session_id,
        harnessInstanceId: row.harness_instance_id,
        model: `${row.provider_id}/${row.model_id}`,
        provenance: { providerId: row.provider_id, modelId: row.model_id },
        status: row.status,
        startedAt: row.started_at,
        endedAt: row.ended_at,
      })),
      total: counted.total,
    };
  });

  const PlannerSessionListRow = Schema.Struct({
    goal_id: Schema.String,
    title: Schema.String,
    harness_session_id: Schema.String,
    created_at: Schema.Finite,
    round_id: Schema.NullOr(Schema.String),
    status: Schema.NullOr(Schema.String),
    harness_instance_id: Schema.NullOr(Schema.String),
    provider_id: Schema.NullOr(Schema.String),
    model_id: Schema.NullOr(Schema.String),
    started_at: Schema.NullOr(Schema.Finite),
    ended_at: Schema.NullOr(Schema.Finite),
    disposition: Schema.NullOr(Schema.String),
  });

  const selectPlannerSessionsForTarget = SqlSchema.findAll({
    Request: Schema.String,
    Result: PlannerSessionListRow,
    execute: (targetId) =>
      sql`SELECT l.goal_id AS goal_id, g.title AS title,
                 l.harness_session_id AS harness_session_id, l.created_at AS created_at,
                 r.id AS round_id, r.status AS status,
                 r.harness_instance_id AS harness_instance_id,
                 r.provider_id AS provider_id, r.model_id AS model_id,
                 r.started_at AS started_at, r.ended_at AS ended_at,
                 r.disposition AS disposition
          FROM planner_lineages l
          JOIN goals g ON g.id = l.goal_id
          LEFT JOIN planner_rounds r ON r.id = (
            SELECT p.id FROM planner_rounds p
            WHERE p.goal_id = l.goal_id
            ORDER BY p.started_at DESC, p.id DESC
            LIMIT 1)
          WHERE g.target_id = ${targetId}
          ORDER BY l.created_at DESC, l.goal_id DESC`,
  });

  /**
   * The planner sessions a target's goals have, newest first (A7 U8b): one per goal's
   * lineage — the session every planning round of that goal resumes — with its latest round,
   * which says whether it is running, what it runs on, and how it last ended.
   *
   * One per goal, like `goal_sessions`, so it grows by the operator's goals and is not
   * bounded; the rounds themselves, which grow with every replan, are read one per lineage.
   * A lineage whose rounds were never recorded reads with every round field null.
   */
  const plannerSessionsForTarget = Effect.fn(
    "ObservationStore.plannerSessionsForTarget",
  )(function* (targetId: string) {
    const rows = yield* selectPlannerSessionsForTarget(targetId).pipe(
      Effect.mapError(lift("planner_lineages", targetId)),
    );
    return rows.map((row) => ({
      goalId: row.goal_id,
      goalName: row.title,
      harnessSessionId: row.harness_session_id,
      createdAt: row.created_at,
      round:
        row.round_id === null || row.status === null || row.started_at === null
          ? null
          : {
              roundId: row.round_id,
              status: row.status,
              harnessInstanceId: row.harness_instance_id,
              model:
                row.provider_id === null || row.model_id === null
                  ? null
                  : `${row.provider_id}/${row.model_id}`,
              provenance:
                row.provider_id === null || row.model_id === null
                  ? null
                  : { providerId: row.provider_id, modelId: row.model_id },
              startedAt: row.started_at,
              endedAt: row.ended_at,
              disposition: row.disposition,
            },
    }));
  });

  const StageSessionListRow = Schema.Struct({
    round_id: Schema.String,
    stage: Schema.Finite,
    kind: Schema.String,
    definition_id: Schema.String,
    harness_session_id: Schema.String,
    harness_instance_id: Schema.NullOr(Schema.String),
    permissions: Schema.NullOr(Schema.String),
    provider_id: Schema.NullOr(Schema.String),
    model_id: Schema.NullOr(Schema.String),
    status: Schema.String,
    started_at: Schema.NullOr(Schema.Finite),
    ended_at: Schema.NullOr(Schema.Finite),
    round_status: Schema.String,
    round_started_at: Schema.Finite,
    round_number: Schema.Finite,
    goal_id: Schema.String,
    title: Schema.String,
  });

  const selectStageSessionsForTarget = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, limit: Schema.Finite }),
    Result: StageSessionListRow,
    /*
     * The page first, then the round numbers (goal port G1, D1 review M2): the number is a
     * window over the paged rows' goals' rounds, computed once per round, not a correlated
     * count per stage row over every round of the goal — that was quadratic in the rounds
     * (4,000 rounds took 4.5 s, synchronously, on every Agent sessions refresh). The
     * numbering is the same: by start, ties by id.
     */
    execute: ({ targetId, limit }) =>
      sql`WITH page AS (
            SELECT s.round_id AS round_id, s.stage AS stage, s.kind AS kind,
                   s.definition_id AS definition_id,
                   s.harness_session_id AS harness_session_id,
                   s.harness_instance_id AS harness_instance_id,
                   s.permissions AS permissions,
                   s.provider_id AS provider_id, s.model_id AS model_id,
                   s.status AS status, s.started_at AS started_at,
                   s.ended_at AS ended_at,
                   r.status AS round_status, r.started_at AS round_started_at,
                   g.id AS goal_id, g.title AS title
            FROM round_stages s
            JOIN planner_rounds r ON r.id = s.round_id
            JOIN goals g ON g.id = r.goal_id
            WHERE g.target_id = ${targetId} AND s.harness_session_id IS NOT NULL
            ORDER BY COALESCE(s.started_at, r.started_at) DESC, s.round_id DESC,
                     s.stage DESC
            LIMIT ${limit}
          ),
          numbered AS (
            SELECT p.id AS id,
                   ROW_NUMBER() OVER (
                     PARTITION BY p.goal_id ORDER BY p.started_at, p.id
                   ) AS round_number
            FROM planner_rounds p
            WHERE p.goal_id IN (SELECT DISTINCT goal_id FROM page)
          )
          SELECT page.round_id AS round_id, page.stage AS stage, page.kind AS kind,
                 page.definition_id AS definition_id,
                 page.harness_session_id AS harness_session_id,
                 page.harness_instance_id AS harness_instance_id,
                 page.permissions AS permissions,
                 page.provider_id AS provider_id, page.model_id AS model_id,
                 page.status AS status, page.started_at AS started_at,
                 page.ended_at AS ended_at, page.round_status AS round_status,
                 page.round_started_at AS round_started_at,
                 numbered.round_number AS round_number,
                 page.goal_id AS goal_id, page.title AS title
          FROM page
          JOIN numbered ON numbered.id = page.round_id
          ORDER BY COALESCE(page.started_at, page.round_started_at) DESC,
                   page.round_id DESC, page.stage DESC`,
  });

  /**
   * Every planner stage session of a target's rounds, newest first (slice 6c §7, goal port
   * D1): each stage — the main agent and each challenger — runs in a fresh session of its
   * own, so each is its own row on Agent sessions, with its role, its round's number within
   * its goal, the goal, and what it ran on. Bounded like worker sessions: rounds grow with
   * the loop. A stage never started has no session and is not listed.
   */
  const stageSessionsForTarget = Effect.fn(
    "ObservationStore.stageSessionsForTarget",
  )(function* (targetId: string, limit: number) {
    const rows = yield* selectStageSessionsForTarget({ targetId, limit }).pipe(
      Effect.mapError(lift("round_stages", targetId)),
    );
    return rows.map((row) => ({
      roundId: row.round_id,
      roundNumber: row.round_number,
      roundStatus: row.round_status,
      stage: row.stage,
      role: stageKindOf(row.kind),
      definitionId: row.definition_id,
      harnessSessionId: row.harness_session_id,
      harnessInstanceId: row.harness_instance_id,
      permissions: row.permissions,
      model:
        row.provider_id === null || row.model_id === null
          ? null
          : `${row.provider_id}/${row.model_id}`,
      provenance:
        row.provider_id === null || row.model_id === null
          ? null
          : { providerId: row.provider_id, modelId: row.model_id },
      status: row.status,
      startedAt: row.started_at ?? row.round_started_at,
      endedAt: row.ended_at,
      goalId: row.goal_id,
      goalName: row.title,
    }));
  });

  /* ── The scope importer's sessions ─────────────────────────────────────────── */

  const ImportSessionRow = Schema.Struct({
    harness_session_id: Schema.String,
    harness_instance_id: Schema.NullOr(Schema.String),
    model: Schema.String,
    model_options: Schema.NullOr(jsonModelOptions),
    opened_at: Schema.Finite,
    import_ids: Schema.String,
    entries_in: Schema.Finite,
    entries_out: Schema.Finite,
    assets: Schema.Finite,
    ended_at: Schema.NullOr(Schema.Finite),
    latest_import_id: Schema.String,
    ended_reason: Schema.NullOr(ImportSessionEndReason),
    agent_id: Schema.String,
  });

  /**
   * One row per harness session on a target, newest first, with what each wrote.
   *
   * **The three figures are counted here, from the rows the writes themselves left, and are
   * stored nowhere** — `0024`'s commentary has the argument. `scope.entry.added` events
   * carry the entry's `effect` in their payload and the scope they were written under, and
   * only those with `created` true (or absent, on an event older than the field) count: a
   * no-op add writes a record too (see `addScopeEntry`) and added nothing.
   *
   * **Assets count by the same rule** (U8 review): an `asset.imported` event whose
   * `created` is true, which is the one import that put the asset in the target's file.
   * `importAsset` is the only writer of `asset_imports` and always appends the event, with
   * `created` read off its own insert, so the field is on every such event. A session that
   * recorded again an asset another session (or a worker) had already written counts it
   * nowhere: counting its `asset_imports` rows instead read "0 in · 0 out · 3 assets" for a
   * session that added nothing, and put the same three assets on two sessions' rows. Both
   * kinds of event are inserted in the same transaction as the entry or asset they describe,
   * so they cannot disagree with it, and a figure that is read from them cannot go stale.
   *
   * **The session is the unit, and a session may have had several runs.** `import_sessions`
   * is keyed by import id, so a continuation that mints a fresh id is a second row naming
   * the same `harness_session_id`. Every count therefore ranges over *every* scope any run
   * of the session wrote under (the `IN` subquery), and the outer query keeps one row per
   * session — the one that opened it, with the earliest `opened_at` and the lower import id
   * on a tie. Two runs of one session that both recorded a host count it once, because only
   * the first of them created it.
   *
   * **Only sessions the harness confirmed creating are listed** (`session_created_at`,
   * `0025`). A row is written before its session exists, so an unconfirmed row may name an id
   * the harness never minted, and offering it for "Continue" is offering a resume against
   * nothing. A confirmed session that has written nothing is listed with zeros: zero writes
   * does not mean it never existed.
   *
   * **What the index covers.** `import_sessions_target_idx` serves the outer scan (a
   * target's rows, newest first). The dedup `NOT EXISTS` and the correlated subqueries probe
   * `(target_id, harness_session_id)`, which that index does not serve: they are per-session
   * scans of one target's small table, not an indexed lookup, and nothing here claims more.
   *
   * `ended_at` is the session's, not a run's (`0026`): the latest run's ending once every
   * confirmed run of it has one, and `NULL` while any of them is still open. `count(*)`
   * against `count(ended_at)` is that test — the second counts only the ended runs.
   *
   * `import_ids` is a comma-joined list because an import id is minted (`imp_` and a
   * timestamp-ordered identifier) and never contains one, and because the route needs them
   * to ask the in-memory registry whether any run is still going.
   *
   * `latest_import_id` is the session's newest confirmed run — the one a message to the
   * session is addressed to, because an import id names one authority period and only the
   * latest can still hold one — and `ended_reason` is that run's (`0027`), read only once
   * the session as a whole has ended, so it is `NULL` exactly when `ended_at` is.
   *
   * **`model` is that latest run's too, not the opening row's.** A model switch (A6 F4)
   * rewrites only the run it was made on, and a reopen opens its successor on the latest
   * run's model, so the rows of one session can name different models and only the latest
   * says what the conversation is on now and will reopen on. The other columns read from the
   * opening row cannot differ along a session: `opened_at` is meant to be the opening's,
   * `agent_id` is pinned once the first message is sent, and a switch stays within the
   * pinned `harness_instance_id`. **`model_options` is the latest run's** for the same reason:
   * a switch writes the options with the model.
   */
  const selectImportSessions = SqlSchema.findAll({
    Request: Schema.String,
    Result: ImportSessionRow,
    execute: (targetId) =>
      sql`SELECT
            s.harness_session_id AS harness_session_id,
            s.harness_instance_id AS harness_instance_id,
            (SELECT r.model FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id
                AND r.session_created_at IS NOT NULL
              ORDER BY r.opened_at DESC, r.import_id DESC
              LIMIT 1) AS model,
            (SELECT r.model_options FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id
                AND r.session_created_at IS NOT NULL
              ORDER BY r.opened_at DESC, r.import_id DESC
              LIMIT 1) AS model_options,
            s.opened_at AS opened_at,
            s.agent_id AS agent_id,
            (SELECT group_concat(r.import_id) FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id) AS import_ids,
            (SELECT count(*) FROM events e
              WHERE e.kind = 'scope.entry.added'
                AND json_extract(e.payload, '$.effect') = 'in'
                AND coalesce(json_extract(e.payload, '$.created'), 1) = 1
                AND e.caller_scope IN (
                  SELECT r.caller_scope FROM import_sessions r
                  WHERE r.target_id = s.target_id
                    AND r.harness_session_id = s.harness_session_id)) AS entries_in,
            (SELECT count(*) FROM events e
              WHERE e.kind = 'scope.entry.added'
                AND json_extract(e.payload, '$.effect') = 'out'
                AND coalesce(json_extract(e.payload, '$.created'), 1) = 1
                AND e.caller_scope IN (
                  SELECT r.caller_scope FROM import_sessions r
                  WHERE r.target_id = s.target_id
                    AND r.harness_session_id = s.harness_session_id)) AS entries_out,
            (SELECT count(*) FROM events e
              WHERE e.kind = 'asset.imported'
                AND json_extract(e.payload, '$.created') = 1
                AND e.caller_scope IN (
                  SELECT r.caller_scope FROM import_sessions r
                  WHERE r.target_id = s.target_id
                    AND r.harness_session_id = s.harness_session_id)) AS assets,
            (SELECT CASE WHEN count(*) = count(r.ended_at) THEN max(r.ended_at) END
              FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id
                AND r.session_created_at IS NOT NULL) AS ended_at,
            (SELECT r.import_id FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id
                AND r.session_created_at IS NOT NULL
              ORDER BY r.opened_at DESC, r.import_id DESC
              LIMIT 1) AS latest_import_id,
            (SELECT CASE WHEN (SELECT count(*) FROM import_sessions o
                                WHERE o.target_id = s.target_id
                                  AND o.harness_session_id = s.harness_session_id
                                  AND o.session_created_at IS NOT NULL
                                  AND o.ended_at IS NULL) = 0
                         THEN r.ended_reason END
              FROM import_sessions r
              WHERE r.target_id = s.target_id
                AND r.harness_session_id = s.harness_session_id
                AND r.session_created_at IS NOT NULL
              ORDER BY r.opened_at DESC, r.import_id DESC
              LIMIT 1) AS ended_reason
          FROM import_sessions s
          WHERE s.target_id = ${targetId}
            AND s.session_created_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM import_sessions o
              WHERE o.target_id = s.target_id
                AND o.harness_session_id = s.harness_session_id
                AND o.session_created_at IS NOT NULL
                AND (o.opened_at < s.opened_at
                  OR (o.opened_at = s.opened_at AND o.import_id < s.import_id)))
          ORDER BY s.opened_at DESC, s.import_id DESC`,
  });

  /**
   * Every harness session a target's scope imports have run on, newest first, each with what
   * it wrote.
   *
   * **An index of somebody else's storage, as {@link goalSession} is**: a row says the
   * harness minted this id for an import, never that the harness still holds it. What was
   * said in it is the harness's to answer and is not read here.
   */
  const importSessions = Effect.fn("ObservationStore.importSessions")(
    function* (targetId: string) {
      const rows = yield* selectImportSessions(targetId).pipe(
        Effect.mapError(lift("import_sessions", targetId)),
      );
      return rows.map((row) => ({
        harnessSessionId: row.harness_session_id,
        harnessInstanceId: row.harness_instance_id,
        model: row.model,
        modelOptions: row.model_options,
        openedAt: row.opened_at,
        importIds: row.import_ids.split(","),
        entriesIn: row.entries_in,
        entriesOut: row.entries_out,
        assets: row.assets,
        endedAt: row.ended_at,
        endedReason: row.ended_at === null ? null : row.ended_reason,
        latestImportId: row.latest_import_id,
        agentId: row.agent_id,
      }));
    },
  );

  /**
   * Records that an import run is on a harness session.
   *
   * **Called with the session id before the session exists**, which is the attempt rows'
   * arrangement (`AgentHarness.newSessionId`): the row names the session first, so a crash
   * between creating it and writing this leaves no live session nobody can find. The cost is
   * the one that arrangement already accepts — an id for a session that was never created.
   * Such a row is **not listed** until {@link confirmImportSession} records that the harness
   * created the session (`0025`), so an unconfirmed row cannot be offered for a resume.
   *
   * The caller scope is {@link callerScopeOf}'s, computed here and stored, so the tallies
   * join on the exact string the importer's writes are filed under. `DO NOTHING` on the
   * import id: ids are minted, so a conflict is a retry of this very write.
   */
  const recordImportSession = Effect.fn("ObservationStore.recordImportSession")(
    function* (input: {
      readonly importId: string;
      readonly targetId: string;
      readonly harnessSessionId: string;
      readonly harnessInstanceId: string | null;
      readonly model: string;
      readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
      readonly pages?: readonly string[] | undefined;
      readonly agentId: string;
      /** The system prompt its session was opened with (goal port slice F). */
      readonly systemPrompt?: string | undefined;
    }) {
      const openedAt = yield* Clock.currentTimeMillis;
      // `0015`'s encoding, so the two columns compare byte for byte.
      const modelOptions = canonicalModelOptions(input.modelOptions ?? null);
      const callerScope = callerScopeOf({
        _tag: "importer",
        targetId: input.targetId,
        importId: input.importId,
      });
      yield* sql`INSERT INTO import_sessions (
            import_id, target_id, harness_session_id, harness_instance_id, model,
            model_options, pages, caller_scope, opened_at, agent_id, system_prompt
          ) VALUES (
            ${input.importId}, ${input.targetId}, ${input.harnessSessionId},
            ${input.harnessInstanceId}, ${input.model},
            ${modelOptions === null ? null : JSON.stringify(modelOptions)},
            ${input.pages === undefined ? null : JSON.stringify(input.pages)},
            ${callerScope}, ${openedAt}, ${input.agentId},
            ${input.systemPrompt ?? null}
          )
          ON CONFLICT(import_id) DO NOTHING`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
    },
  );

  /**
   * Rewrites the pages an import's entries may cite (`0029`), after a message widened them.
   *
   * The whole list rather than an append, because the list's owner is the in-memory registry
   * that decided it (`progress.addLinks`) and this is its durable copy. An unknown import id
   * updates nothing rather than failing: the row's own write is advisory.
   */
  const recordImportPages = Effect.fn("ObservationStore.recordImportPages")(
    function* (importId: string, pages: readonly string[]) {
      yield* sql`UPDATE import_sessions SET pages = ${JSON.stringify(pages)}
            WHERE import_id = ${importId}`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
    },
  );

  /**
   * Records that an import run's session was switched to another model of its harness (A6
   * F4), answering whether the row exists.
   *
   * `import_sessions.model` and `model_options` hold the session's **current** model only,
   * which is what a reopen opens its successor on; no history of switches is kept (see the
   * compromise noted at the reopen in `import/scopeImporter.ts`). One statement, so one
   * implicit transaction, written after the harness answered and never around it.
   */
  const recordImportSessionModel = Effect.fn(
    "ObservationStore.recordImportSessionModel",
  )(function* (input: {
    readonly importId: string;
    readonly model: string;
    readonly modelOptions: readonly ModelOptionSelection[] | undefined;
  }) {
    const rows = yield* updateImportSessionModel(input).pipe(
      Effect.mapError(lift("import_sessions", input.importId)),
    );
    return rows.length > 0;
  });

  const updateImportSessionModel = SqlSchema.findAll({
    Request: Schema.Struct({
      importId: Schema.String,
      model: Schema.String,
      modelOptions: Schema.UndefinedOr(Schema.Array(ModelOptionSelection)),
    }),
    Result: Schema.Struct({ import_id: Schema.String }),
    execute: (request) => {
      const modelOptions = canonicalModelOptions(request.modelOptions ?? null);
      return sql`UPDATE import_sessions
          SET model = ${request.model},
              model_options = ${modelOptions === null ? null : JSON.stringify(modelOptions)}
          WHERE import_id = ${request.importId}
          RETURNING import_id`;
    },
  });

  /**
   * Records that the harness created the session an import run's row names.
   *
   * Called once `createSession` has returned, and by nothing else: this is the only thing that
   * makes {@link importSessions} list the row. It is idempotent (`session_created_at IS NULL`
   * keeps the first instant), and an unknown import id updates nothing rather than failing,
   * because the row's own write is advisory and may not have landed.
   */
  const confirmImportSession = Effect.fn(
    "ObservationStore.confirmImportSession",
  )(function* (importId: string) {
    const confirmedAt = yield* Clock.currentTimeMillis;
    yield* sql`UPDATE import_sessions
          SET session_created_at = ${confirmedAt}
          WHERE import_id = ${importId} AND session_created_at IS NULL`.pipe(
      Effect.mapError(asDatabaseError("query")),
    );
  });

  /**
   * Records that an import's authority period has ended, and why (`0026`, `0027`). Called
   * when the session is closed, by whatever closed it.
   *
   * `ended_at` and `ended_reason` are written together and by the first close only —
   * `ended_at IS NULL` keeps the first instant and its reason, so a stop followed by the
   * layer's finalizer records the stop as `operator`, not `shutdown`. Never cleared: a later
   * authority period on the same harness session is a new import id and a new row. An
   * unknown import id updates nothing rather than failing, because the row's own write is
   * advisory and may not have landed.
   */
  const endImportSession = Effect.fn("ObservationStore.endImportSession")(
    function* (importId: string, reason: ImportSessionEndReason) {
      const endedAt = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE import_sessions
            SET ended_at = ${endedAt}, ended_reason = ${reason}
            WHERE import_id = ${importId} AND ended_at IS NULL`.pipe(
        Effect.mapError(asDatabaseError("query")),
      );
    },
  );

  const selectImportSessionEnd = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      ended_at: Schema.NullOr(Schema.Finite),
      ended_reason: Schema.NullOr(ImportSessionEndReason),
    }),
    execute: (importId) =>
      sql`SELECT ended_at, ended_reason FROM import_sessions
            WHERE import_id = ${importId}`,
  });

  /**
   * How an import's authority period ended, or `undefined` while it has not — what the
   * importer toolkit's `checkGoalAuthority` analogue reads.
   *
   * **`undefined` for an import with no row**, and that is the index being advisory rather
   * than a hole: `recordImportSession`'s failure is logged and the import runs regardless,
   * so refusing an unindexed import's writes would turn a failed index write into a failed
   * import. `reason` is `null` for a row ended before `0027` recorded why.
   *
   * Which reasons refuse a write is the toolkit's rule, not this read's (`0027`).
   */
  const importSessionEnd = Effect.fn("ObservationStore.importSessionEnd")(
    function* (importId: string) {
      const row = yield* selectImportSessionEnd(importId).pipe(
        Effect.mapError(lift("import_sessions", importId)),
      );
      return Option.match(row, {
        onNone: () => undefined,
        onSome: (value) =>
          value.ended_at === null
            ? undefined
            : { endedAt: value.ended_at, reason: value.ended_reason },
      });
    },
  );

  const selectImportSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      target_id: Schema.String,
      harness_session_id: Schema.String,
      harness_instance_id: Schema.NullOr(Schema.String),
      model: Schema.String,
      model_options: Schema.NullOr(jsonModelOptions),
      pages: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
      ended_at: Schema.NullOr(Schema.Finite),
      ended_reason: Schema.NullOr(ImportSessionEndReason),
      session_created_at: Schema.NullOr(Schema.Finite),
      agent_id: Schema.String,
      latest_import_id: Schema.NullOr(Schema.String),
      system_prompt: Schema.NullOr(Schema.String),
    }),
    // `latest_import_id` is `selectImportSessions`' subquery, correlated to this row: the
    // newest confirmed run of the same harness session on the same target.
    execute: (importId) =>
      sql`SELECT s.target_id, s.harness_session_id, s.harness_instance_id, s.model,
                 s.model_options, s.pages, s.ended_at, s.ended_reason,
                 s.session_created_at, s.agent_id, s.system_prompt,
                 (SELECT r.import_id FROM import_sessions r
                   WHERE r.target_id = s.target_id
                     AND r.harness_session_id = s.harness_session_id
                     AND r.session_created_at IS NOT NULL
                   ORDER BY r.opened_at DESC, r.import_id DESC
                   LIMIT 1) AS latest_import_id
            FROM import_sessions s
            WHERE s.import_id = ${importId}`,
  });

  /**
   * One import run's row, or `undefined` when this file holds none — what a message
   * addressed to an import reads before deciding whether to deliver, refuse or reopen.
   *
   * Unconfirmed rows are returned too: the caller asks about an id it was handed, and a row
   * whose session never opened is still a run that ended (`open_failed`).
   */
  const importSession = Effect.fn("ObservationStore.importSession")(function* (
    importId: string,
  ) {
    const row = yield* selectImportSession(importId).pipe(
      Effect.mapError(lift("import_sessions", importId)),
    );
    return Option.match(row, {
      onNone: () => undefined,
      onSome: (value) => ({
        targetId: value.target_id,
        harnessSessionId: value.harness_session_id,
        harnessInstanceId: value.harness_instance_id,
        model: value.model,
        modelOptions: value.model_options,
        pages: value.pages,
        endedAt: value.ended_at,
        endedReason: value.ended_reason,
        confirmedAt: value.session_created_at,
        agentId: value.agent_id,
        latestImportId: value.latest_import_id,
        // The system prompt its session was opened with (goal port slice F), for a resume.
        systemPrompt: value.system_prompt,
      }),
    });
  });

  /** What a recorded steer answers with, and what a retry of one replays. */
  const SteerResult = Schema.Struct({
    roundId: Schema.String,
    goalId: Schema.String,
    /**
     * Which way the directive reached the planner.
     *
     * `steered` — injected into a round that was already live, which is the case that
     * appends `plan.round.steered`. `opened` — carried in the opening prompt of a round
     * opened for it, which appends nothing because the round was never redirected.
     *
     * **It is on the stored result because the retry answer depends on it**, which is the
     * whole of Important finding 1: an operation that reached the planner through a new
     * round must not reach it a second time as a steer, and a caller replaying the receipt
     * has to be told which of the two happened the first time.
     */
    how: Schema.Literals(["steered", "opened", "queued"]),
    urgency: Schema.Literals(["queued", "preemptive"]),
    messageId: Schema.String,
    steeredAt: Schema.Finite,
  });

  const selectSteerReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ result: Schema.String }),
    execute: (key) =>
      sql`SELECT result FROM command_receipts WHERE key = ${key}`,
  });

  /**
   * What one `steer_planner` operation already did, if anything.
   *
   * **A read, before either branch of the tool decides anything**, and it exists because of
   * a measured double delivery: `steer_planner` has two ways of reaching the planner, only
   * one of them used to write a receipt, and a retry that fell down the other branch
   * delivered the same directive twice — once in a round's opening prompt and once as a
   * steer into that same round, with a `plan.round.steered` event claiming a redirect that
   * never happened.
   *
   * So the receipt is the operation's whole identity: **one `operation_id`, one delivery,
   * whichever branch took it.** A retry replays this answer and sends nothing. An operation
   * first used while a round was live, retried when none is, replays `steered` rather than
   * opening a round for a directive the planner already has; and the other way round for
   * `opened`.
   *
   * It does **not** compare request hashes, and that is deliberate rather than an omission.
   * The directive text is not in the hashed input — the record carries no directive, by
   * design — so a reused id with different words is indistinguishable from a retry to
   * everything durable, and pretending otherwise is the mistake Important finding 3 names.
   * The agent is told what the id already did; the tool's description is where the rule
   * "a new directive needs a new operation id" lives.
   */
  const steerReceipt = Effect.fn("ObservationStore.steerReceipt")(function* (
    caller: CallerContext,
    operationId: string,
  ) {
    const agent = yield* goalCallerOrFail(caller, "steer a planner round");
    const key = `${agent.callerScope}:steer_planner:${operationId}`;
    const row = yield* selectSteerReceipt(key).pipe(
      Effect.mapError(lift("command_receipts", key)),
    );
    if (Option.isNone(row)) return undefined;
    return yield* replayResult(key, SteerResult, row.value.result);
  });

  /**
   * Records that the goal agent steered one of its goal's rounds.
   *
   * **The record is the whole point and it carries no directive text.** A steer is `opaque`
   * on both drivers' narration (DECISIONS.md §24.1, consequence 6), so without this event
   * a round whose framing changed mid-flight would read as having answered the question it
   * opened with. What the event holds is the round, the goal, the urgency and the derived
   * message id; the directive itself is the conversation's, and this build stores no
   * conversation.
   *
   * **It checks the round belongs to the caller's goal and nothing else about it.** Not its
   * status: by the time this is called the directive has already been delivered — see
   * `plan/planSupervisor.ts` on why delivery comes first — and refusing to record a steer
   * that landed would leave the round's transcript claiming the round was never redirected.
   * A round that settled between the delivery and this call is recorded as steered because
   * it was.
   *
   * **`how: "opened"` writes the receipt and no event.** That branch is the directive
   * travelling in a round's *opening prompt*: nothing was redirected, so an event would be
   * a false claim — and the receipt is still written, because without it a retry of the
   * same operation would deliver the directive a second time as a steer. The receipt is the
   * operation's identity on both branches; see {@link steerReceipt}, which is what a caller
   * reads before it decides which branch to take.
   */
  const recordRoundSteer = Effect.fn("ObservationStore.recordRoundSteer")(
    function* (
      caller: CallerContext,
      input: {
        readonly operationId: string;
        readonly roundId: string;
        readonly how: "steered" | "opened" | "queued";
        readonly urgency: "queued" | "preemptive";
        readonly messageId: string;
      },
    ) {
      const agent = yield* goalCallerOrFail(caller, "steer a planner round");
      const key = `${agent.callerScope}:steer_planner:${input.operationId}`;
      const requestHash = hashRequest(agent, input);
      const steeredAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              const receipt = existing.value;
              if (receipt.request_hash !== requestHash) {
                return yield* new MutationError({
                  reason: "conflict",
                  detail: `operation ${input.operationId} was already used to steer with different arguments`,
                });
              }
              return {
                ...(yield* replayResult(key, SteerResult, receipt.result)),
                replayed: true,
              };
            }
            const round = yield* roundOrFail(input.roundId);
            if (
              round === undefined ||
              round.goal_id !== agent.goalId ||
              round.target_id !== agent.targetId
            ) {
              return yield* new MutationError({
                reason: "invalid",
                detail: `round ${input.roundId} is not a round of goal ${agent.goalId}, so no steer of it was recorded`,
              });
            }
            const result: typeof SteerResult.Type = {
              roundId: input.roundId,
              goalId: agent.goalId,
              how: input.how,
              urgency: input.urgency,
              messageId: input.messageId,
              steeredAt,
            };
            yield* sql`INSERT INTO command_receipts (
                  key, caller_scope, operation, operation_id, request_hash, result,
                  created_at
                ) VALUES (
                  ${key}, ${agent.callerScope}, 'steer_planner', ${input.operationId},
                  ${requestHash}, ${JSON.stringify(result)}, ${steeredAt}
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            // The event, on the `steered` branch only: an `opened` round was not
            // redirected and an event saying it was would be the one claim a later reader
            // cannot check against anything else. A queued steer is recorded by
            // `queueRoundSteer`, and `plan.round.steered` follows only once it is delivered.
            if (input.how === "steered") {
              yield* appendEvent({
                kind: "plan.round.steered",
                targetId: agent.targetId,
                // The goal agent's own scope: a steer is the one round-related mutation an
                // authenticated agent causes rather than the host, and this column is what
                // puts the item in the goal's conversation as well as under the round.
                callerScope: agent.callerScope,
                intentId: null,
                attemptId: null,
                operation: "steer_planner",
                operationId: input.operationId,
                // The round, because that is what the event is *about*. The goal is in the
                // payload and in the scope.
                subjectId: input.roundId,
                payload: {
                  roundId: input.roundId,
                  goalId: agent.goalId,
                  urgency: input.urgency,
                  messageId: input.messageId,
                  queued: false,
                },
                recordedAt: steeredAt,
              });
            }
            return { ...result, replayed: false };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /* ── Steers held for a round's main agent (goal-loop slice 4a, fix 2) ─────── */

  const RoundSteerRow = Schema.Struct({
    message_id: Schema.String,
    round_id: Schema.String,
    goal_id: Schema.String,
    target_id: Schema.String,
    caller_scope: Schema.String,
    operation_id: Schema.String,
    directive: Schema.String,
    urgency: Schema.Literals(["queued", "preemptive"]),
    state: RoundSteerState,
    reason: Schema.NullOr(SteerNotDeliveredReason),
    queued_at: Schema.Finite,
    settled_at: Schema.NullOr(Schema.Finite),
  });
  const toStoredSteer = (row: typeof RoundSteerRow.Type): StoredSteer => ({
    messageId: row.message_id,
    roundId: row.round_id,
    goalId: row.goal_id,
    targetId: row.target_id,
    callerScope: row.caller_scope,
    operationId: row.operation_id,
    directive: row.directive,
    urgency: row.urgency,
    state: row.state,
    reason: row.reason,
    queuedAt: row.queued_at,
    settledAt: row.settled_at,
  });
  const STEER_COLUMNS = `message_id, round_id, goal_id, target_id, caller_scope,
    operation_id, directive, urgency, state, reason, queued_at, settled_at`;
  const selectSteersOfRound = SqlSchema.findAll({
    Request: Schema.String,
    Result: RoundSteerRow,
    execute: (roundId) =>
      sql.unsafe(
        `SELECT ${STEER_COLUMNS} FROM round_steers WHERE round_id = ?
         ORDER BY queued_at, message_id`,
        [roundId],
      ),
  });
  const selectSteersOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: RoundSteerRow,
    execute: (goalId) =>
      sql.unsafe(
        `SELECT ${STEER_COLUMNS} FROM round_steers WHERE goal_id = ?
         ORDER BY queued_at DESC, message_id DESC LIMIT 50`,
        [goalId],
      ),
  });
  const selectSteerByMessage = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: RoundSteerRow,
    execute: (messageId) =>
      sql.unsafe(
        `SELECT ${STEER_COLUMNS} FROM round_steers WHERE message_id = ?`,
        [messageId],
      ),
  });
  const selectStillQueuedSteers = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RoundSteerRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${STEER_COLUMNS} FROM round_steers WHERE state = 'queued'
         ORDER BY queued_at, message_id`,
        [],
      ),
  });
  const selectRoundNumber = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ n: Schema.Finite }),
    execute: (roundId) =>
      sql`SELECT COUNT(*) AS n FROM planner_rounds AS earlier
          INNER JOIN planner_rounds AS this ON this.id = ${roundId}
          WHERE earlier.goal_id = this.goal_id
            AND (earlier.started_at < this.started_at
              OR (earlier.started_at = this.started_at AND earlier.id <= this.id))`,
  });

  /** A round's place among its goal's rounds, from 1, for "round N" in a sentence. */
  const roundNumberOf = (roundId: string) =>
    selectRoundNumber(roundId).pipe(
      Effect.map((row) => Math.max(1, row.n)),
      Effect.mapError(lift("planner_rounds", roundId)),
    );

  /**
   * Holds a steer for a round's main agent: the row, the receipt and a
   * `plan.round.steer.queued` event, in one transaction.
   *
   * **Nothing here claims the round was steered.** That is `plan.round.steered`, written
   * by {@link markSteersDelivered} once the main agent actually takes it. The supervisor
   * calls this under the round's steer lock, so a main agent whose message is being built
   * either takes this row into its opening or finds it as a late steer: there is no gap in
   * which a queued steer is neither.
   *
   * A retry under the same operation id replays the receipt and writes nothing.
   */
  const queueRoundSteer = Effect.fn("ObservationStore.queueRoundSteer")(
    function* (
      caller: CallerContext,
      input: {
        readonly operationId: string;
        readonly roundId: string;
        readonly urgency: "queued" | "preemptive";
        readonly messageId: string;
        readonly directive: string;
      },
    ) {
      const agent = yield* goalCallerOrFail(caller, "steer a planner round");
      const key = `${agent.callerScope}:steer_planner:${input.operationId}`;
      const requestHash = hashRequest(agent, {
        operationId: input.operationId,
        roundId: input.roundId,
        how: "queued",
        urgency: input.urgency,
        messageId: input.messageId,
      });
      const queuedAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* findReceipt(key).pipe(
              Effect.mapError(lift("command_receipts", key)),
            );
            if (Option.isSome(existing)) {
              return {
                ...(yield* replayResult(
                  key,
                  SteerResult,
                  existing.value.result,
                )),
                replayed: true,
              };
            }
            const round = yield* roundOrFail(input.roundId);
            if (
              round === undefined ||
              round.goal_id !== agent.goalId ||
              round.target_id !== agent.targetId
            ) {
              return yield* new MutationError({
                reason: "invalid",
                detail: `round ${input.roundId} is not a round of goal ${agent.goalId}, so no steer was queued for it`,
              });
            }
            if (round.status !== "running") {
              return yield* new MutationError({
                reason: "conflict",
                detail: `round ${input.roundId} is no longer running, so no steer was queued for it`,
              });
            }
            const result: typeof SteerResult.Type = {
              roundId: input.roundId,
              goalId: agent.goalId,
              how: "queued",
              urgency: input.urgency,
              messageId: input.messageId,
              steeredAt: queuedAt,
            };
            yield* sql`INSERT INTO command_receipts (
                  key, caller_scope, operation, operation_id, request_hash, result,
                  created_at
                ) VALUES (
                  ${key}, ${agent.callerScope}, 'steer_planner', ${input.operationId},
                  ${requestHash}, ${JSON.stringify(result)}, ${queuedAt}
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            yield* sql`INSERT INTO round_steers (
                  message_id, round_id, goal_id, target_id, caller_scope, operation_id,
                  directive, urgency, state, reason, queued_at, settled_at
                ) VALUES (
                  ${input.messageId}, ${input.roundId}, ${agent.goalId}, ${agent.targetId},
                  ${agent.callerScope}, ${input.operationId}, ${input.directive},
                  ${input.urgency}, 'queued', NULL, ${queuedAt}, NULL
                )`.pipe(Effect.mapError(asDatabaseError("transaction")));
            const roundNumber = yield* roundNumberOf(input.roundId);
            yield* appendEvent({
              kind: "plan.round.steer.queued",
              targetId: agent.targetId,
              callerScope: agent.callerScope,
              intentId: null,
              attemptId: null,
              operation: "steer_planner",
              operationId: input.operationId,
              subjectId: input.roundId,
              payload: {
                roundId: input.roundId,
                roundNumber,
                goalId: agent.goalId,
                urgency: input.urgency,
                messageId: input.messageId,
                queued: true,
              },
              recordedAt: queuedAt,
            });
            return { ...result, replayed: false };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** A round's queued steers, oldest first: what its main agent's opening carries. */
  const queuedSteersOf = Effect.fn("ObservationStore.queuedSteersOf")(
    function* (roundId: string) {
      const rows = yield* selectSteersOfRound(roundId).pipe(
        Effect.mapError(lift("round_steers", roundId)),
      );
      return rows.filter((row) => row.state === "queued").map(toStoredSteer);
    },
  );

  /** Every steer queued for one round, whatever became of it, oldest first. */
  const roundSteers = Effect.fn("ObservationStore.roundSteers")(function* (
    roundId: string,
  ) {
    const rows = yield* selectSteersOfRound(roundId).pipe(
      Effect.mapError(lift("round_steers", roundId)),
    );
    return rows.map(toStoredSteer);
  });

  /** {@link roundSteers} for a page of rounds, by round id, in one statement (goal port G2). */
  const selectSteersOfRounds = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: RoundSteerRow,
    execute: (roundIds) =>
      sql`SELECT message_id, round_id, goal_id, target_id, caller_scope, operation_id,
            directive, urgency, state, reason, queued_at, settled_at
          FROM round_steers WHERE round_id IN ${sql.in(roundIds)}
          ORDER BY queued_at, message_id`,
  });
  const roundSteersFor = Effect.fn("ObservationStore.roundSteersFor")(
    function* (roundIds: readonly string[]) {
      const byRound = new Map<string, StoredSteer[]>();
      if (roundIds.length === 0) return byRound;
      const rows = yield* selectSteersOfRounds(roundIds).pipe(
        Effect.mapError(lift("round_steers", roundIds.join(","))),
      );
      for (const row of rows) {
        const list = byRound.get(row.round_id) ?? [];
        list.push(toStoredSteer(row));
        byRound.set(row.round_id, list);
      }
      return byRound as ReadonlyMap<string, readonly StoredSteer[]>;
    },
  );

  /** The goal's most recent queued steers (up to 50), newest first. */
  const goalSteers = Effect.fn("ObservationStore.goalSteers")(function* (
    goalId: string,
  ) {
    const rows = yield* selectSteersOfGoal(goalId).pipe(
      Effect.mapError(lift("round_steers", goalId)),
    );
    return rows.map(toStoredSteer);
  });

  /** One steer by its message id, for a replayed `steer_planner` to say what became of it. */
  const steerByMessage = Effect.fn("ObservationStore.steerByMessage")(
    function* (messageId: string) {
      const row = yield* selectSteerByMessage(messageId).pipe(
        Effect.mapError(lift("round_steers", messageId)),
      );
      return Option.isSome(row) ? toStoredSteer(row.value) : undefined;
    },
  );

  /**
   * Marks queued steers delivered and writes `plan.round.steered` for each: the record
   * that the round's main agent was redirected, under the goal agent's own scope so it
   * reaches the goal's conversation. Only rows still `queued` move; the count says how
   * many did. `via` says how: in the main agent's opening, or sent once it was prompted.
   */
  const markSteersDelivered = Effect.fn("ObservationStore.markSteersDelivered")(
    function* (
      roundId: string,
      messageIds: readonly string[],
      via: "opening" | "late",
    ) {
      if (messageIds.length === 0) return 0;
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* selectSteersOfRound(roundId).pipe(
              Effect.mapError(lift("round_steers", roundId)),
            );
            const wanted = new Set(messageIds);
            const moving = rows.filter(
              (row) => row.state === "queued" && wanted.has(row.message_id),
            );
            if (moving.length === 0) return 0;
            const roundNumber = yield* roundNumberOf(roundId);
            for (const row of moving) {
              yield* sql`UPDATE round_steers SET state = 'delivered', settled_at = ${at}
                WHERE message_id = ${row.message_id} AND state = 'queued'`.pipe(
                Effect.mapError(asDatabaseError("transaction")),
              );
              yield* appendEvent({
                kind: "plan.round.steered",
                targetId: row.target_id,
                callerScope: row.caller_scope,
                intentId: null,
                attemptId: null,
                operation: "steer_planner",
                operationId: row.operation_id,
                subjectId: roundId,
                payload: {
                  roundId,
                  roundNumber,
                  goalId: row.goal_id,
                  urgency: row.urgency,
                  messageId: row.message_id,
                  queued: true,
                  via,
                },
                recordedAt: at,
              });
            }
            return moving.length;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Gives up on steers still queued: `not_delivered` with the reason, and a
   * `plan.round.steer.not_delivered` event for each carrying the round, the reason and the
   * directive. `roundId` limits it to one round (a round that ended); `undefined` takes
   * every steer still queued in this target, which is the startup sweep's case — no
   * process is driving any round when it runs. `messageIds` limits it further.
   */
  const markSteersNotDelivered = Effect.fn(
    "ObservationStore.markSteersNotDelivered",
  )(function* (input: {
    readonly roundId: string | undefined;
    readonly reason: typeof SteerNotDeliveredReason.Type;
    readonly messageIds?: readonly string[] | undefined;
    /**
     * Only steers queued before this moment (slice 4a review 3's carry-over, 4a): the
     * startup sweep passes when this process started, so a steer queued into a round this
     * process opened while the sweep ran is not marked `server_stopped` for no reason.
     */
    readonly queuedBefore?: number | undefined;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows =
            input.roundId === undefined
              ? yield* selectStillQueuedSteers(undefined).pipe(
                  Effect.mapError(lift("round_steers", "queued")),
                )
              : yield* selectSteersOfRound(input.roundId).pipe(
                  Effect.mapError(lift("round_steers", input.roundId)),
                );
          const only =
            input.messageIds === undefined
              ? undefined
              : new Set(input.messageIds);
          const moving = rows.filter(
            (row) =>
              row.state === "queued" &&
              (only === undefined || only.has(row.message_id)) &&
              (input.queuedBefore === undefined ||
                row.queued_at < input.queuedBefore),
          );
          const numbers = new Map<string, number>();
          for (const row of moving) {
            yield* sql`UPDATE round_steers
                SET state = 'not_delivered', reason = ${input.reason}, settled_at = ${at}
                WHERE message_id = ${row.message_id} AND state = 'queued'`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            const roundNumber =
              numbers.get(row.round_id) ?? (yield* roundNumberOf(row.round_id));
            numbers.set(row.round_id, roundNumber);
            yield* appendEvent({
              kind: "plan.round.steer.not_delivered",
              targetId: row.target_id,
              callerScope: row.caller_scope,
              intentId: null,
              attemptId: null,
              operation: "steer_planner",
              operationId: row.operation_id,
              subjectId: row.round_id,
              payload: {
                roundId: row.round_id,
                roundNumber,
                goalId: row.goal_id,
                urgency: row.urgency,
                messageId: row.message_id,
                reason: input.reason,
                directive: row.directive,
              },
              recordedAt: at,
            });
          }
          return moving.map((row) => toStoredSteer(row));
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const selectAttemptsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: AttemptRow,
    execute: (goalId) =>
      sql.unsafe(
        `SELECT ${attemptColumnsQualified} FROM attempts
         INNER JOIN intents ON intents.id = attempts.intent_id
         WHERE intents.goal_id = ?
         ORDER BY attempts.started_at, attempts.id`,
        [goalId],
      ),
  });

  /**
   * Every attempt made under one goal, oldest first, across all of its intents.
   *
   * **A join rather than `attemptsForIntent` in a loop**, for the reason
   * `observationsForGoal` is one: the goal agent asks "what work has been done here" once,
   * and N+1 statements for an answer SQLite can produce in one is the kind of read that is
   * fine until a goal has forty intents.
   *
   * The rows as stored, including `status` as a plain string — `AttemptRow` says why — so a
   * reader that meets an unrecognised status reports it against the row rather than failing
   * the read of every attempt beside it.
   */
  const selectAttemptsForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: AttemptRow,
    execute: (intentId) =>
      sql.unsafe(
        `SELECT ${attemptColumns} FROM attempts WHERE intent_id = ?
         ORDER BY started_at, id`,
        [intentId],
      ),
  });

  /** One intent's attempts, oldest first (goal-loop slice 5a). */
  const attemptsForIntent = Effect.fn("ObservationStore.attemptsForIntent")(
    function* (intentId: string) {
      return yield* selectAttemptsForIntent(intentId).pipe(
        Effect.mapError(lift("attempts", intentId)),
      );
    },
  );

  /* ── The read gate of a finding intent (findings loop F5) ─────────────────── */

  /**
   * The attempt that opened an attempt's harness session: itself, or — for one that
   * reopened a session (`continues_attempt_id`, a Resume or an unpause) — the first of
   * that line. What a session has read is kept under it, so it survives the reopen.
   */
  const sessionRootOf = Effect.fnUntraced(function* (attemptId: string) {
    let root = attemptId;
    for (let hops = 0; hops < 64; hops += 1) {
      const rows = yield* sql<{
        continues_attempt_id: string | null;
      }>`SELECT continues_attempt_id FROM attempts WHERE id = ${root}`.pipe(
        Effect.mapError(lift("attempts", root)),
      );
      const before = rows[0]?.continues_attempt_id ?? null;
      if (before === null) break;
      root = before;
    }
    return root;
  });

  /**
   * Records that an attempt's worker was returned one intent by `read_intent`. Kept in the
   * file, not in memory as a round's reads are (`mcp/roundReads.ts`): a finding intent's
   * worker must have read each linked intent before its first write, and a server restart
   * or a reopened session must not make it read again — or let it skip the read.
   */
  const markIntentRead = Effect.fn("ObservationStore.markIntentRead")(
    function* (attemptId: string, intentId: string) {
      const at = yield* Clock.currentTimeMillis;
      const root = yield* sessionRootOf(attemptId);
      yield* sql`INSERT INTO attempt_reads (attempt_id, intent_id, read_at)
          VALUES (${root}, ${intentId}, ${at})
          ON CONFLICT(attempt_id, intent_id) DO NOTHING`.pipe(
        Effect.mapError(lift("attempt_reads", attemptId)),
      );
    },
  );

  /**
   * The linked intents of an attempt's intent its session has not read yet, in the
   * planner's order. Empty for any intent but a finding one, and once each was read — by
   * this attempt or by the one whose session it reopened. A **new** session (the chain's
   * next worker) starts with nothing read.
   */
  const unreadLinkedIntents = Effect.fn("ObservationStore.unreadLinkedIntents")(
    function* (attemptId: string) {
      const root = yield* sessionRootOf(attemptId);
      const rows = yield* sql<{
        intent_id: string;
      }>`SELECT finding_intent_links.exploration_intent_id AS intent_id
          FROM attempts
          JOIN finding_intent_links
            ON finding_intent_links.finding_intent_id = attempts.intent_id
          WHERE attempts.id = ${attemptId}
            AND NOT EXISTS (
              SELECT 1 FROM attempt_reads
               WHERE attempt_reads.attempt_id = ${root}
                 AND attempt_reads.intent_id =
                     finding_intent_links.exploration_intent_id)
          ORDER BY finding_intent_links.position`.pipe(
        Effect.mapError(lift("attempt_reads", attemptId)),
      );
      return rows.map((row) => row.intent_id);
    },
  );

  /**
   * Which finding intents build on each exploration intent of one goal: exploration intent
   * id → the finding intents that link it, oldest first. What puts `→ <finding intent>` on
   * an exploration observation's line once its lead has been taken up.
   */
  const findingLinksForGoal = Effect.fn("ObservationStore.findingLinksForGoal")(
    function* (goalId: string) {
      const rows = yield* sql<{
        exploration_intent_id: string;
        finding_intent_id: string;
      }>`SELECT finding_intent_links.exploration_intent_id AS exploration_intent_id,
            finding_intent_links.finding_intent_id AS finding_intent_id
          FROM finding_intent_links
          JOIN intents ON intents.id = finding_intent_links.finding_intent_id
          WHERE intents.goal_id = ${goalId}
          -- Oldest first, and in the order they were created within one millisecond.
          ORDER BY intents.created_at, intents.rowid`.pipe(
        Effect.mapError(lift("finding_intent_links", goalId)),
      );
      const links = new Map<string, string[]>();
      for (const row of rows)
        links.set(row.exploration_intent_id, [
          ...(links.get(row.exploration_intent_id) ?? []),
          row.finding_intent_id,
        ]);
      return links as ReadonlyMap<string, readonly string[]>;
    },
  );

  const attemptsForGoal = Effect.fn("ObservationStore.attemptsForGoal")(
    function* (goalId: string) {
      return yield* selectAttemptsForGoal(goalId).pipe(
        Effect.mapError(lift("attempts", goalId)),
      );
    },
  );

  const EventRow = Schema.Struct({
    id: Schema.String,
    sequence: Schema.Int,
    target_id: Schema.String,
    kind: Schema.String,
    payload: Schema.String,
    caller_scope: Schema.NullOr(Schema.String),
    intent_id: Schema.NullOr(Schema.String),
    attempt_id: Schema.NullOr(Schema.String),
    operation: Schema.String,
    operation_id: Schema.NullOr(Schema.String),
    subject_id: Schema.String,
    recorded_at: Schema.Finite,
  });

  const selectEvents = SqlSchema.findAll({
    Request: Schema.Struct({ after: Schema.Int, limit: Schema.Int }),
    Result: EventRow,
    execute: (request) =>
      sql`SELECT id, sequence, target_id, kind, payload, caller_scope, intent_id,
            attempt_id, operation, operation_id, subject_id, recorded_at
          FROM events
          WHERE sequence > ${request.after}
          ORDER BY sequence
          LIMIT ${request.limit}`,
  });

  /** One stored event row as the reader's shape, its payload decoded as JSON. */
  const decodedEvent = (row: typeof EventRow.Type) =>
    Effect.map(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
        row.payload,
      ).pipe(
        Effect.mapError(
          (issue) =>
            new StoredRowError({
              table: "events",
              rowId: row.id,
              detail: "payload is not JSON",
              cause: issue,
            }),
        ),
      ),
      (payload): RecordedEvent => ({
        eventId: row.id,
        sequence: row.sequence,
        targetId: row.target_id,
        kind: row.kind,
        payload,
        callerScope: row.caller_scope,
        intentId: row.intent_id,
        attemptId: row.attempt_id,
        operation: row.operation,
        operationId: row.operation_id,
        subjectId: row.subject_id,
        recordedAt: row.recorded_at,
      }),
    );

  /**
   * Committed events in ascending sequence order after a cursor.
   *
   * This is the read §8 specifies, and it is here so that what Sprint 02 writes can be
   * proven readable in order — including across a restart. It is **not** the durable
   * consumer §8 describes: there is no stored cursor, no acknowledgement, no PubSub
   * wake-up and no catch-up sweep. Those are Sprint 03, and this is the query they will
   * be built on.
   *
   * `payload` is handed back as decoded JSON rather than a validated shape, because the
   * event schema is ours and grows: a reader tolerates fields it does not declare
   * (`unknownField`) instead of failing on an event a later build wrote.
   */
  const eventsAfter = Effect.fn("ObservationStore.eventsAfter")(function* (
    after = 0,
    limit = 500,
  ) {
    const rows = yield* selectEvents({ after, limit }).pipe(
      Effect.mapError(lift("events", `after:${String(after)}`)),
    );
    return yield* Effect.forEach(rows, decodedEvent);
  });

  const selectAttemptEvents = SqlSchema.findAll({
    Request: Schema.Struct({ attemptId: Schema.String, limit: Schema.Int }),
    Result: Schema.Struct({ ...EventRow.fields, total: Schema.Int }),
    // The two host-originated kinds are spelled here as `appendAttemptEvent` writes them;
    // `run/liveTranscript.ts`'s `ATTEMPT_SUBJECT_KINDS` reads the same two the same way.
    execute: (request) =>
      sql`SELECT id, sequence, target_id, kind, payload, caller_scope, intent_id,
            attempt_id, operation, operation_id, subject_id, recorded_at,
            count(*) OVER () AS total
          FROM events
          WHERE attempt_id = ${request.attemptId}
             OR (subject_id = ${request.attemptId}
                 AND kind IN ('attempt.started', 'attempt.settled'))
          ORDER BY sequence DESC
          LIMIT ${request.limit}`,
  });

  /**
   * One attempt's own committed events, oldest first: the newest `limit` of them, and how
   * many it has in all (bug-forge C1 fix 2, M1).
   *
   * What the attempt transcript page places among the conversation — Run started, the
   * assets and observations its worker recorded, Run settled — read from the target's file,
   * so a page reloaded long after the attempt does not depend on the browser's live window
   * still holding them.
   *
   * **Two columns, because the attempt is in two places.** A worker's own write carries the
   * attempt as its caller authority (`attempt_id`). `attempt.started` and `attempt.settled`
   * are host-originated and carry none — `appendAttemptEvent` writes the three authority
   * columns null and the attempt as `subject_id` — so they are matched by subject and kind.
   * Matching `subject_id` alone would take any later kind whose subject happens to be the
   * attempt; matching `attempt_id` alone loses the run's own beginning and end.
   *
   * The newest are kept when there are more than `limit`, as the replay keeps its newest
   * messages; `total` says how many there were, so the page can say what it does not show.
   */
  const attemptEvents = Effect.fn("ObservationStore.attemptEvents")(function* (
    attemptId: string,
    limit = 1000,
  ) {
    const rows = yield* selectAttemptEvents({ attemptId, limit }).pipe(
      Effect.mapError(lift("events", `attempt:${attemptId}`)),
    );
    const events = yield* Effect.forEach([...rows].reverse(), decodedEvent);
    return { events, total: rows[0]?.total ?? 0 };
  });

  const OutboxRow = Schema.Struct({
    id: Schema.String,
    sequence: Schema.Int,
    target_id: Schema.String,
    request_type: Schema.String,
    payload: Schema.String,
    recovery_policy: Schema.String,
    caused_by_event_id: Schema.String,
    status: Schema.String,
    attempts: Schema.Int,
    lease_owner: Schema.NullOr(Schema.String),
    lease_expires_at: Schema.NullOr(Schema.Finite),
    next_attempt_at: Schema.NullOr(Schema.Finite),
    last_error: Schema.NullOr(Schema.String),
    enqueued_at: Schema.Finite,
    completed_at: Schema.NullOr(Schema.Finite),
  });

  const outboxColumns = Object.keys(OutboxRow.fields).join(", ");

  const selectPending = SqlSchema.findAll({
    Request: Schema.Void,
    Result: OutboxRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${outboxColumns} FROM outbox WHERE status = 'pending'
         ORDER BY sequence`,
        [],
      ),
  });

  /**
   * Undispatched side-effect requests, oldest first.
   *
   * A read, and only a read: nothing here claims a row, takes a lease or marks one
   * in flight. This sprint's claim is that a committed obligation survives a crash, and
   * this is how that is checked. Dispatching is Sprint 03.
   */
  const pendingRequests = Effect.fn("ObservationStore.pendingRequests")(
    function* () {
      const rows = yield* selectPending().pipe(
        Effect.mapError(lift("outbox", "status:pending")),
      );
      return yield* Effect.forEach(rows, (row) =>
        Effect.map(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
            row.payload,
          ).pipe(
            Effect.mapError(
              (issue) =>
                new StoredRowError({
                  table: "outbox",
                  rowId: row.id,
                  detail: "payload is not JSON",
                  cause: issue,
                }),
            ),
          ),
          (payload): OutboxEntry => ({
            outboxId: row.id,
            sequence: row.sequence,
            targetId: row.target_id,
            requestType: row.request_type,
            payload,
            recoveryPolicy: row.recovery_policy,
            causedByEventId: row.caused_by_event_id,
            status: row.status,
            attempts: row.attempts,
            leaseOwner: row.lease_owner,
            leaseExpiresAt: row.lease_expires_at,
            nextAttemptAt: row.next_attempt_at,
            lastError: row.last_error,
            enqueuedAt: row.enqueued_at,
            completedAt: row.completed_at,
          }),
        ),
      );
    },
  );

  /**
   * One outbox row as a caller reads it, with its payload parsed.
   *
   * Shared by every read below rather than written per query: the mapping is fifteen
   * fields, and a second copy is a place for one of them to be forgotten.
   */
  const toOutboxEntry = (row: typeof OutboxRow.Type) =>
    Effect.map(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
        row.payload,
      ).pipe(
        Effect.mapError(
          (issue) =>
            new StoredRowError({
              table: "outbox",
              rowId: row.id,
              detail: "payload is not JSON",
              cause: issue,
            }),
        ),
      ),
      (payload): OutboxEntry => ({
        outboxId: row.id,
        sequence: row.sequence,
        targetId: row.target_id,
        requestType: row.request_type,
        payload,
        recoveryPolicy: row.recovery_policy,
        causedByEventId: row.caused_by_event_id,
        status: row.status,
        attempts: row.attempts,
        leaseOwner: row.lease_owner,
        leaseExpiresAt: row.lease_expires_at,
        nextAttemptAt: row.next_attempt_at,
        lastError: row.last_error,
        enqueuedAt: row.enqueued_at,
        completedAt: row.completed_at,
      }),
    );

  const selectContinuations = SqlSchema.findAll({
    Request: Schema.Struct({
      status: Schema.String,
      since: Schema.Finite,
      includeCancelled: Schema.Int,
    }),
    Result: OutboxRow,
    execute: (request) =>
      sql.unsafe(
        `SELECT ${outboxColumns} FROM outbox
          WHERE request_type = 'agent.continue'
            AND (? = '' OR status = ?)
            AND enqueued_at >= ?
            AND (? = 1 OR status <> 'cancelled')
          ORDER BY sequence`,
        [
          request.status,
          request.status,
          request.since,
          request.includeCancelled,
        ],
      ),
  });

  /**
   * Continuation requests, filtered the two ways the dispatcher needs (S7).
   *
   * One query rather than three, because the three differ only in a `WHERE`: the rows to
   * dispatch (`pending`, from the beginning of time), the rows a *lease* was taken on and
   * never settled (`in_flight`), and the rows the chain cap counts (any status but
   * `cancelled`, inside the cap's window). A cancelled row is excluded from the count
   * deliberately: it is a continuation this server *refused*, and counting a refusal
   * towards the cap would make one cap breach silence the chain for ever.
   */
  const continuationRequests = Effect.fn(
    "ObservationStore.continuationRequests",
  )(function* (filter?: {
    readonly status?: "pending" | "in_flight" | undefined;
    readonly since?: number | undefined;
    readonly includeCancelled?: boolean | undefined;
  }) {
    const rows = yield* selectContinuations({
      status: filter?.status ?? "",
      since: filter?.since ?? 0,
      includeCancelled: filter?.includeCancelled === true ? 1 : 0,
    }).pipe(Effect.mapError(lift("outbox", "agent.continue")));
    return yield* Effect.forEach(rows, toOutboxEntry);
  });

  /**
   * Records that a continuation is owed, and queues it, in one transaction (S7.4).
   *
   * **This is what the outbox is for**, and the two writes are why it is one transaction.
   * The `agent.continuation.requested` event is the fact — this server established that a
   * session's process is gone and decided a turn is owed — and the row is the *obligation*
   * it implies. Written separately, a crash in between would leave either an obligation
   * nobody can explain (which the `caused_by_event_id` foreign key refuses outright) or a
   * recorded decision that silently never happens.
   *
   * It writes **nothing about the continuation's outcome**, because none has been reached:
   * dispatching is a separate pass, possibly in a later process, and what it did is the
   * row's own `status` and `last_error`.
   *
   * Note what is *not* folded in here: the terminalization. That is `recordRecovery`'s
   * transaction and it has already committed by the time this runs — S7.1's ordering, and
   * the reason this is a second pass rather than a flag on the first. A crash between the
   * two loses nothing: the next boot's sweep re-asks the harness about a row that is
   * `uncertain` (which is still swept) and enqueues then.
   */
  const enqueueContinuation = Effect.fn("ObservationStore.enqueueContinuation")(
    function* (input: {
      readonly targetId: string;
      /** The attempt, import or goal this is about. The event's `subject_id`. */
      readonly subjectId: string;
      readonly payload: Record<string, unknown>;
    }) {
      const now = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const event = yield* appendEvent({
              kind: "agent.continuation.requested",
              targetId: input.targetId,
              // Host-originated, like `attempt.started` and `attempt.settled`: the startup
              // sweep presents no credential, and filling these in would claim the subject
              // asked for its own continuation.
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "enqueue_continuation",
              operationId: null,
              subjectId: input.subjectId,
              payload: input.payload,
              recordedAt: now,
            });
            const queued = yield* enqueueRequest({
              requestType: "agent.continue",
              targetId: input.targetId,
              payload: input.payload,
              causedByEventId: event.eventId,
              enqueuedAt: now,
            });
            return { ...queued, eventId: event.eventId, requestedAt: now };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Takes a lease on one continuation request, or answers `false`.
   *
   * The `0013` lease columns, used for the first time and for what they are for. A single
   * `UPDATE` whose `WHERE` is the whole claim — `pending`, or `in_flight` under a lease
   * that has expired — so two dispatchers cannot both believe they own a row even though
   * this deployment has one writer. `attempts` is incremented here rather than at
   * settlement, because what it counts is dispatch attempts, and a dispatcher that died
   * mid-way made one.
   */
  const claimContinuation = Effect.fn("ObservationStore.claimContinuation")(
    function* (input: {
      readonly outboxId: string;
      readonly leaseOwner: string;
      readonly leaseFor: number;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const claimed = yield* sql<{ id: string }>`UPDATE outbox
          SET status = 'in_flight',
              attempts = attempts + 1,
              lease_owner = ${input.leaseOwner},
              lease_expires_at = ${now + input.leaseFor}
          WHERE id = ${input.outboxId}
            AND request_type = 'agent.continue'
            AND (status = 'pending'
                 OR (status = 'in_flight' AND lease_expires_at < ${now}))
          RETURNING id`.pipe(Effect.mapError(asDatabaseError("query")));
      return claimed.length > 0;
    },
  );

  /**
   * Records what became of one continuation request.
   *
   * Three terminal answers and each says something different, which is why the column is
   * not a boolean: `succeeded` is a turn the surface accepted, `failed` is one it refused
   * or one whose outcome was lost, and `cancelled` is one this server decided not to send —
   * the operator switched continuation off, or the chain is at its cap. `last_error` carries
   * the sentence in every case but the first, because "why did nothing happen" is the
   * question an operator will have.
   *
   * Guarded to `in_flight`, so only the dispatcher holding the lease settles it.
   */
  const settleContinuation = Effect.fn("ObservationStore.settleContinuation")(
    function* (input: {
      readonly outboxId: string;
      readonly status: "succeeded" | "failed" | "cancelled";
      readonly detail?: string | undefined;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const settled = yield* sql<{ id: string }>`UPDATE outbox
          SET status = ${input.status},
              completed_at = ${now},
              lease_owner = NULL,
              lease_expires_at = NULL,
              last_error = ${input.detail ?? null}
          WHERE id = ${input.outboxId} AND status = 'in_flight'
          RETURNING id`.pipe(Effect.mapError(asDatabaseError("query")));
      return settled.length > 0;
    },
  );

  const selectAnchors = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      observation_id: Schema.String,
      position: Schema.Int,
    }),
    execute: (intentId) =>
      sql`SELECT observation_id, position FROM intent_anchors
          WHERE intent_id = ${intentId} ORDER BY position`,
  });

  /** The observations one intent is anchored to, in the order the caller gave. */
  const anchorsForIntent = Effect.fn("ObservationStore.anchorsForIntent")(
    function* (intentId: string) {
      const rows = yield* selectAnchors(intentId).pipe(
        Effect.mapError(lift("intent_anchors", intentId)),
      );
      return rows.map((row) => row.observation_id);
    },
  );

  const AssetRow = Schema.Struct({
    id: Schema.String,
    target_id: Schema.String,
    kind: Schema.String,
    identity: Schema.String,
    host: Schema.String,
    port: Schema.Int,
    scheme: Schema.NullOr(Schema.String),
    method: Schema.NullOr(Schema.String),
    path: Schema.NullOr(Schema.String),
    first_seen_at: Schema.Finite,
  });
  const assetColumns = Object.keys(AssetRow.fields).join(", ");

  const selectAssets = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AssetRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${assetColumns} FROM assets ORDER BY first_seen_at, identity`,
        [],
      ),
  });

  /** Every asset recorded in this target's file, oldest first. */
  const assets = Effect.fn("ObservationStore.assets")(function* () {
    return yield* selectAssets().pipe(Effect.mapError(lift("assets", "all")));
  });

  const DiscoveryRow = Schema.Struct({
    asset_id: Schema.String,
    operation_id: Schema.String,
    caller_scope: Schema.String,
    intent_id: Schema.String,
    attempt_id: Schema.String,
    discovered_as: Schema.String,
    note: Schema.String,
    discovered_at: Schema.Finite,
  });
  const discoveryColumns = Object.keys(DiscoveryRow.fields).join(", ");

  const selectDiscoveries = SqlSchema.findAll({
    Request: Schema.String,
    Result: DiscoveryRow,
    execute: (assetId) =>
      sql.unsafe(
        `SELECT ${discoveryColumns} FROM asset_discoveries WHERE asset_id = ?
         ORDER BY discovered_at, operation_id`,
        [assetId],
      ),
  });

  /** Every discovery of one asset, in the order they were recorded. */
  const discoveriesOfAsset = Effect.fn("ObservationStore.discoveriesOfAsset")(
    function* (assetId: string) {
      return yield* selectDiscoveries(assetId).pipe(
        Effect.mapError(lift("asset_discoveries", assetId)),
      );
    },
  );

  const ImportRow = Schema.Struct({
    asset_id: Schema.String,
    operation_id: Schema.String,
    caller_scope: Schema.String,
    source_url: Schema.String,
    imported_as: Schema.String,
    note: Schema.String,
    imported_at: Schema.Finite,
  });
  const importColumns = Object.keys(ImportRow.fields).join(", ");

  const selectImports = SqlSchema.findAll({
    Request: Schema.String,
    Result: ImportRow,
    execute: (assetId) =>
      sql.unsafe(
        `SELECT ${importColumns} FROM asset_imports WHERE asset_id = ?
         ORDER BY imported_at, operation_id`,
        [assetId],
      ),
  });

  /**
   * Every import of one asset, in the order they were recorded.
   *
   * {@link discoveriesOfAsset}'s sibling, and the second half of "how did this asset come
   * to be known" — which D14 accepts as a read over two tables rather than one, and
   * deliberately does not paper over with a union view until a caller wants it. Served by
   * the primary key, which leads with `asset_id`.
   */
  const importsOfAsset = Effect.fn("ObservationStore.importsOfAsset")(
    function* (assetId: string) {
      return yield* selectImports(assetId).pipe(
        Effect.mapError(lift("asset_imports", assetId)),
      );
    },
  );

  const AssetWithProvenanceRow = Schema.Struct({
    ...AssetRow.fields,
    /** How many separate operations have recorded this asset. */
    discoveries: Schema.Int,
    /**
     * The attempt that found it first, and the intent that attempt was working.
     *
     * Null for an asset no attempt found, which is a real and intended case rather than a
     * schema shortfall: the scope importer records its assets through `importAsset`, whose
     * provenance row is in `asset_imports` and whose authority is the operator's (D14).
     * `recordAsset` writes a discovery in the same transaction as the asset, so anything a
     * worker found has at least one.
     */
    first_attempt_id: Schema.NullOr(Schema.String),
    first_intent_id: Schema.NullOr(Schema.String),
    /** When it was most recently seen, which is not when it was first seen. */
    last_discovered_at: Schema.NullOr(Schema.Finite),
    /**
     * How many separate import operations have recorded this asset (D14).
     *
     * **The other half of "how did this come to be known", and without it the
     * Surface graph reads an imported asset as an absence.** `discoveries: 0` with a null first
     * attempt is exactly right for a host the importer read off a program page — there was
     * no attempt, because the importer runs before any exist — but a screen that has only
     * those two fields can say nothing better than "no recorded discovery", which is a
     * sentence about a gap. An asset the importer recorded is not a gap: it is a host the
     * program's own page named, which is provenance, and `asset_imports` is where it is.
     *
     * Zero for an asset only a worker found, which is the mirror image and equally real.
     * An asset both paths have touched has a count in each, and neither number is the
     * other's — which is the whole reason D14 gave the importer its own table rather than
     * relaxing `asset_discoveries`.
     */
    imports: Schema.Int,
    /**
     * The program page it was first read off, or null if it was never imported.
     *
     * The page rather than the note, because the page is the part an operator can go and
     * check. The note — where on the page — is on the import row for anyone who opens it.
     */
    first_source_url: Schema.NullOr(Schema.String),
  });

  /**
   * Every asset with its discovery aggregate, in one statement.
   *
   * The aggregate is here rather than assembled by the caller because the surfaces that
   * want it — the browser's estate list and the worker's `list_assets` — both want it per
   * row, and reading it per asset would be one statement per row. Three correlated
   * subqueries over `asset_discoveries`, which is indexed by its own primary key
   * `(asset_id, operation_id)`.
   *
   * **No pagination, deliberately, and this is the design's live open question.** Its
   * Deferred section leaves per-entry aggregates and pagination to be decided together,
   * and this read is the agent-side half of that question. Returning every row matches
   * `assets()` and `list_observations`, and it is the choice that cannot be wrong about
   * *which* rows an operator sees; what it can be is slow, on a target with a very large
   * estate. That is a real limit and it is recorded rather than guessed at.
   */
  /**
   * `assetColumns`, qualified with the table.
   *
   * The statement below has correlated subqueries naming `asset_discoveries` columns, so
   * every column from `assets` is qualified rather than bare. Derived from the same
   * `Object.keys` list as `assetColumns`, so the `SELECT` cannot drift from the decoder.
   */
  const qualifiedAssetColumns = Object.keys(AssetRow.fields)
    .map((column) => `assets.${column}`)
    .join(", ");

  const selectAssetsWithProvenance = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AssetWithProvenanceRow,
    execute: () =>
      sql.unsafe(
        `SELECT ${qualifiedAssetColumns},
           (SELECT COUNT(*) FROM asset_discoveries
             WHERE asset_discoveries.asset_id = assets.id) AS discoveries,
           (SELECT attempt_id FROM asset_discoveries
             WHERE asset_discoveries.asset_id = assets.id
             ORDER BY discovered_at, operation_id LIMIT 1) AS first_attempt_id,
           (SELECT intent_id FROM asset_discoveries
             WHERE asset_discoveries.asset_id = assets.id
             ORDER BY discovered_at, operation_id LIMIT 1) AS first_intent_id,
           (SELECT MAX(discovered_at) FROM asset_discoveries
             WHERE asset_discoveries.asset_id = assets.id) AS last_discovered_at,
           (SELECT COUNT(*) FROM asset_imports
             WHERE asset_imports.asset_id = assets.id) AS imports,
           (SELECT source_url FROM asset_imports
             WHERE asset_imports.asset_id = assets.id
             ORDER BY imported_at, operation_id LIMIT 1) AS first_source_url
         FROM assets
         ORDER BY assets.first_seen_at, assets.identity`,
        [],
      ),
  });

  /**
   * The observation → asset links of the target, with what a reader of the asset needs of
   * the observation (goal port G1): per asset and relation the newest
   * {@link ASSET_OBSERVATIONS_BOUND}, newest first, each row carrying how many that asset
   * and relation hold in all. Bounded here (goal port G2, G1 review L5): a login endpoint
   * every observation `used` would otherwise ship every link on each `list_assets` call and
   * each read of the Surface graph's assets. One statement over the edge table's asset index.
   */
  const selectAssetObservations = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, bound: Schema.Finite }),
    Result: Schema.Struct({
      asset_id: Schema.String,
      observation_id: Schema.String,
      relation: Schema.Literals(["tested", "used"]),
      outcome: ObservationOutcome,
      inconclusive_reason: Schema.NullOr(InconclusiveReason),
      tested_claim: Schema.String,
      result_line: Schema.NullOr(Schema.String),
      intent_id: Schema.String,
      goal_id: Schema.String,
      sequence: Schema.Finite,
      recorded_at: Schema.Finite,
      worker_refused: Schema.Finite,
      total: Schema.Finite,
    }),
    execute: ({ targetId, bound }) =>
      sql`WITH ranked AS (
            SELECT oa.asset_id AS asset_id, oa.observation_id AS observation_id,
                   oa.relation AS relation, o.outcome AS outcome,
                   o.inconclusive_reason AS inconclusive_reason,
                   o.tested_claim AS tested_claim, o.result_line AS result_line,
                   o.intent_id AS intent_id,
                   i.goal_id AS goal_id, o.sequence AS sequence,
                   o.recorded_at AS recorded_at,
                   ${REFUSED_OBSERVATION("o")} AS worker_refused,
                   ROW_NUMBER() OVER (
                     PARTITION BY oa.asset_id, oa.relation ORDER BY o.sequence DESC
                   ) AS rank,
                   COUNT(*) OVER (PARTITION BY oa.asset_id, oa.relation) AS total
            FROM observation_assets oa
            JOIN assets a ON a.id = oa.asset_id
            JOIN counted_observations o ON o.id = oa.observation_id
            JOIN intents i ON i.id = o.intent_id
            WHERE a.target_id = ${targetId}
          )
          SELECT asset_id, observation_id, relation, outcome, inconclusive_reason,
                 tested_claim, result_line,
                 intent_id, goal_id, sequence, recorded_at, worker_refused, total
          FROM ranked
          WHERE rank <= ${bound}
          ORDER BY asset_id, sequence DESC, relation`,
  });

  /** {@link selectAssetObservations}, grouped by asset id (goal port G1, bounded in G2). */
  const assetObservations = Effect.fn("ObservationStore.assetObservations")(
    function* (targetId: string) {
      const rows = yield* selectAssetObservations({
        targetId,
        bound: ASSET_OBSERVATIONS_BOUND,
      }).pipe(
        Effect.mapError(lift("observation_assets", `target:${targetId}`)),
      );
      const byAsset = new Map<
        string,
        { refs: AssetObservationRef[]; tested: number; used: number }
      >();
      for (const row of rows) {
        const entry = byAsset.get(row.asset_id) ?? {
          refs: [],
          tested: 0,
          used: 0,
        };
        entry.refs.push({
          observationId: row.observation_id,
          relation: row.relation,
          outcome: row.outcome,
          inconclusiveReason: row.inconclusive_reason,
          ...(row.worker_refused === 1 ? { workerRefused: true as const } : {}),
          testedClaim: row.tested_claim,
          resultLine: row.result_line,
          intentId: row.intent_id,
          goalId: row.goal_id,
          sequence: row.sequence,
          recordedAt: row.recorded_at,
        });
        entry[row.relation] = row.total;
        byAsset.set(row.asset_id, entry);
      }
      return byAsset as ReadonlyMap<string, AssetObservations>;
    },
  );

  /**
   * The assets any observation of one goal linked as `tested` (goal port G1): what the
   * planner's "untested known endpoints" hint subtracts from the in-scope estate.
   */
  const selectTestedAssetsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ asset_id: Schema.String }),
    execute: (goalId) =>
      sql`SELECT DISTINCT oa.asset_id AS asset_id
          FROM observation_assets oa
          JOIN counted_observations o ON o.id = oa.observation_id
          JOIN intents i ON i.id = o.intent_id
          WHERE i.goal_id = ${goalId} AND oa.relation = 'tested'`,
  });
  const testedAssetsForGoal = Effect.fn("ObservationStore.testedAssetsForGoal")(
    function* (goalId: string) {
      const rows = yield* selectTestedAssetsForGoal(goalId).pipe(
        Effect.mapError(lift("observation_assets", `goal:${goalId}`)),
      );
      return new Set(rows.map((row) => row.asset_id)) as ReadonlySet<string>;
    },
  );

  /**
   * The whole scope of one target: its entries and both label sets.
   *
   * What the prompt block is rendered from, and what the Scope tab shows. The labels come
   * with it because from the agent's side there is no difference between "excluded because
   * you typed it" and "excluded because you clicked it" — D6 assembles both lists from
   * all three sources.
   */
  const targetScope = Effect.fn("ObservationStore.targetScope")(function* (
    targetId: string,
  ) {
    const scope = yield* readScope(targetId);
    return {
      entries: scope.entries,
      hostLabels: [...scope.hostLabels.values()],
      assetLabels: scope.labelledAssets,
    };
  });

  /**
   * Every asset with its effective scope state.
   *
   * **This is the one read D5 asks for, and no caller should assemble it.** An asset's
   * state is its own label if present, else its host's label if present, else the
   * derivation over the entries — and a caller that did that join itself would be a second
   * implementation of the ladder.
   *
   * The host label is looked up by the asset's `host` column, which is why that column is
   * normalised by the same function an entry value and a label key go through. This is the
   * line where "a host label covers an endpoint recorded afterwards" is actually true: the
   * endpoint is a different row with no label of its own, and it finds the host's.
   */
  const assetsWithScope = Effect.fn("ObservationStore.assetsWithScope")(
    function* (targetId: string) {
      const rows = yield* selectAssetsWithProvenance().pipe(
        Effect.mapError(lift("assets", "all")),
      );
      const scope = yield* readScope(targetId);
      return rows
        .filter((row) => row.target_id === targetId)
        .map((row) => ({
          asset: row,
          scope: scopeStateOf({
            entries: scope.entries,
            hostLabel: scope.hostLabels.get(row.host),
            assetLabel: scope.assetLabels.get(row.id),
            subject: { host: row.host },
          }),
        }));
    },
  );

  /**
   * One subject's effective state, for a host or an address with no asset behind it.
   *
   * The same ladder minus the asset layer, which is not an omission: a bare host is not an
   * asset row, so there is no asset label for it to have. Used by the scope query tool and
   * by the view when it describes a host group rather than one of its rows.
   */
  const scopeStateOfHost = Effect.fn("ObservationStore.scopeStateOfHost")(
    function* (targetId: string, rawHost: string) {
      /*
       * V2(chat): a subject that ends in a number (127.1, 0x7f.0.0.1) is matched as a name,
       * so it reads "out" even when an address block covering its address is in scope —
       * safe (never "in" for an out host) but inexact. Proper V2: convert such a subject to
       * its dotted address (parseLenientIpv4) before matching, when the scope-query tool
       * gets a caller.
       */
      const host = normaliseHost(rawHost);
      const scope = yield* readScope(targetId);
      return scopeStateOf({
        entries: scope.entries,
        hostLabel: scope.hostLabels.get(host),
        subject: { host },
      });
    },
  );

  /**
   * Adds one scope entry, or refuses it.
   *
   * **Two writers reach this and only two**: the operator typing in the Scope tab, and the
   * scope importer at target creation. Not a worker, not a planner, not the goal agent,
   * and not promotion — promotion writes a label instead. The caller is a
   * {@link HostContext}, so there is no credential path that arrives here at all.
   *
   * Three outcomes, and the second is the one worth knowing about:
   *
   * - **Normalisation refuses it.** `normaliseScopeEntry` decides, and its sentence is
   *   passed through unedited, because it names the remedy.
   * - **A direct contradiction refuses it.** An entry whose kind and value already exist
   *   under the opposite effect is rejected, naming the existing row, so the operator
   *   removes or edits it deliberately. The matcher would cope — out wins — but the screen
   *   cannot show the pair coherently and an operator who authored both did not mean to.
   * - **It already exists, and that is a no-op.** The unique index makes authoring
   *   idempotent, and the result says `created: false` rather than refusing: pressing Add
   *   twice is not an error, and a duplicate row would be a second entry the matcher
   *   evaluates.
   *
   * **The no-op still appends a `scope.entry.added`, carrying `created: false`**, and it is
   * the only thing it writes — `scope_entries` is untouched. Two reasons, and the first is
   * structural. A chat folds each `add_scope_entry` call into the record it produced by
   * position (`pairWrites` in the web chat): there is no shared id between a harness's
   * call and a store event. A call that produced no record would hand every later call
   * the record of the one before it, and the receipt under the operator's eye would name
   * the wrong entry from there on. Fixing that here makes every reader right at once;
   * teaching each reader to compensate would make each of them a place to get it wrong
   * (the importer conversation design, S5.1). The second is that the fact is worth
   * keeping: "the agent tried to add something already in scope" is what an operator
   * reviewing an import wants to know, and the payload names the existing entry.
   *
   * Every count of entries added must therefore read `created` and not the event's kind
   * alone; `selectImportSessions` is the one that does today. An event written before this
   * field existed has none and was always a real addition, so a missing `created` reads as
   * `true`.
   */
  const addScopeEntry = Effect.fn("ObservationStore.addScopeEntry")(function* (
    caller: HostContext,
    input: {
      readonly effect: ScopeEffect;
      readonly kind: ScopeKind;
      readonly value: string;
      readonly source: ScopeEntrySource;
      readonly note?: string | null;
    },
  ) {
    const normalised = normaliseScopeEntry({
      kind: input.kind,
      value: input.value,
    });
    if (isScopeValueRefusal(normalised)) {
      return yield* new MutationError({
        reason: "invalid",
        detail: normalised.detail,
      });
    }
    const recordedAt = yield* Clock.currentTimeMillis;
    const opposite: ScopeEffect = input.effect === "in" ? "out" : "in";

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const clash = yield* findOpposingScopeEntry({
            targetId: caller.targetId,
            effect: opposite,
            kind: input.kind,
            value: normalised,
          }).pipe(Effect.mapError(lift("scope_entries", normalised)));
          if (Option.isSome(clash)) {
            return yield* new MutationError({
              reason: "conflict",
              detail: `'${normalised}' is already ${opposite === "out" ? "an out-of-scope" : "an in-scope"} ${input.kind} entry (${clash.value.id}); an entry cannot be in and out at once. Remove that one first, or label the host by hand on the Surface graph to carve it out without changing the list.`,
            });
          }

          const existing = yield* findOpposingScopeEntry({
            targetId: caller.targetId,
            effect: input.effect,
            kind: input.kind,
            value: normalised,
          }).pipe(Effect.mapError(lift("scope_entries", normalised)));
          if (Option.isSome(existing)) {
            // Idempotent, not refused. Nothing is written and nothing changed.
            const row = yield* findScopeEntryById({
              targetId: caller.targetId,
              entryId: existing.value.id,
            }).pipe(Effect.mapError(lift("scope_entries", existing.value.id)));
            if (Option.isNone(row)) {
              return yield* new DatabaseError({
                operation: "transaction",
                reason: `scope entry ${existing.value.id} was found and could not be read back`,
                cause: existing.value,
              });
            }
            const entry = scopeEntryOf(row.value);
            // The existing entry as it stands, not the call's input: the note and source
            // are the original writer's, and the record says what is in scope rather than
            // what this caller would have written. See the doc comment for why it exists.
            yield* appendEvent({
              kind: "scope.entry.added",
              targetId: caller.targetId,
              callerScope: caller.callerScope,
              intentId: null,
              attemptId: null,
              operation: "add_scope_entry",
              operationId: null,
              subjectId: entry.entryId,
              payload: {
                entryId: entry.entryId,
                effect: entry.effect,
                kind: entry.kind,
                value: entry.value,
                source: entry.source,
                note: entry.note,
                created: false,
              },
              recordedAt,
            });
            return { entry, created: false };
          }

          const entryId = identifier.newScopeEntryId();
          yield* sql`INSERT INTO scope_entries (
              id, target_id, effect, kind, value, source, note, created_at
            ) VALUES (
              ${entryId}, ${caller.targetId}, ${input.effect}, ${input.kind},
              ${normalised}, ${input.source}, ${input.note ?? null}, ${recordedAt}
            )`.pipe(Effect.mapError(asDatabaseError("transaction")));

          yield* appendEvent({
            kind: "scope.entry.added",
            targetId: caller.targetId,
            callerScope: caller.callerScope,
            intentId: null,
            attemptId: null,
            operation: "add_scope_entry",
            operationId: null,
            subjectId: entryId,
            payload: {
              entryId,
              effect: input.effect,
              kind: input.kind,
              value: normalised,
              source: input.source,
              note: input.note ?? null,
              created: true,
            },
            recordedAt,
          });

          return {
            entry: {
              entryId,
              targetId: caller.targetId,
              effect: input.effect,
              kind: input.kind,
              value: normalised,
              source: input.source,
              note: input.note ?? null,
              createdAt: recordedAt,
            } satisfies ScopeEntry,
            created: true,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  /**
   * Removes one scope entry.
   *
   * A real `DELETE`, not a soft one. The entries are the operator's current statement of
   * the estate rather than a record of what they once thought, and the event log holds the
   * history — the same split both label tables use. Removing an entry an operator never
   * had is refused rather than silently succeeding, because a button that appears to work
   * and does nothing is one of this design's named anti-goals.
   */
  const removeScopeEntry = Effect.fn("ObservationStore.removeScopeEntry")(
    function* (caller: HostContext, entryId: string) {
      const recordedAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* findScopeEntryById({
              targetId: caller.targetId,
              entryId,
            }).pipe(Effect.mapError(lift("scope_entries", entryId)));
            if (Option.isNone(row)) {
              return yield* new MutationError({
                reason: "invalid",
                detail: `no scope entry '${entryId}' on target ${caller.targetId}; nothing was removed`,
                absent: true,
              });
            }
            const entry = scopeEntryOf(row.value);
            yield* sql`DELETE FROM scope_entries
                WHERE target_id = ${caller.targetId} AND id = ${entryId}`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            yield* appendEvent({
              kind: "scope.entry.removed",
              targetId: caller.targetId,
              callerScope: caller.callerScope,
              intentId: null,
              attemptId: null,
              operation: "remove_scope_entry",
              operationId: null,
              subjectId: entryId,
              payload: {
                entryId,
                effect: entry.effect,
                kind: entry.kind,
                value: entry.value,
              },
              recordedAt,
            });
            return entry;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Sets or replaces the label on one host.
   *
   * An upsert, because there is exactly one current answer per host and the operator's
   * later decision replaces the earlier one. The history of what it was is in the event
   * log, which is the split `0022`'s own commentary argues for.
   *
   * The host is normalised here rather than by the caller, so a label is always keyed by a
   * string the matcher produces. A label keyed by `App.Acme.Com:443` would be a label that
   * never applies to anything, and it would look set.
   */
  const setHostScopeLabel = Effect.fn("ObservationStore.setHostScopeLabel")(
    function* (
      caller: HostContext,
      input: {
        readonly host: string;
        readonly state: ScopeLabelState;
        readonly reason?: string | null;
      },
    ) {
      const host = normaliseHost(input.host);
      if (host === "") {
        return yield* new MutationError({
          reason: "invalid",
          detail: `'${input.host}' does not name a host, so no label was set`,
        });
      }
      // `127.1` is 127.0.0.1 to every client, so a label keyed by it as typed would be set
      // and never apply: refused as a scope entry spelled that way is, in the same words.
      const numeric = endsInNumberRefusal(input.host, host, "label");
      if (numeric !== undefined) {
        return yield* new MutationError({
          reason: "invalid",
          detail: `${numeric}; no label was set`,
        });
      }
      const recordedAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO host_scope_labels (
                target_id, host, state, reason, set_by, set_at
              ) VALUES (
                ${caller.targetId}, ${host}, ${input.state},
                ${input.reason ?? null}, ${caller.callerScope}, ${recordedAt}
              )
              ON CONFLICT(target_id, host) DO UPDATE SET
                state = excluded.state,
                reason = excluded.reason,
                set_by = excluded.set_by,
                set_at = excluded.set_at`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            yield* appendEvent({
              kind: "scope.host.labelled",
              targetId: caller.targetId,
              callerScope: caller.callerScope,
              intentId: null,
              attemptId: null,
              operation: "set_host_scope_label",
              operationId: null,
              subjectId: host,
              payload: {
                host,
                state: input.state,
                reason: input.reason ?? null,
              },
              recordedAt,
            });
            return {
              targetId: caller.targetId,
              host,
              state: input.state,
              reason: input.reason ?? null,
              setBy: caller.callerScope,
              setAt: recordedAt,
            } satisfies HostScopeLabel;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Clears the label on one host, so the entries decide it again.
   *
   * **A delete rather than a stored `cleared` state**, which the design leaves to the
   * builder. Either satisfies D5 because the event log holds the history regardless, and a
   * delete is chosen because the two label tables hold *current state*: a `cleared` row
   * would be a third value for a two-valued column, and every reader would have to know
   * that it means "ask the entries" rather than "out".
   */
  const clearHostScopeLabel = Effect.fn("ObservationStore.clearHostScopeLabel")(
    function* (caller: HostContext, rawHost: string) {
      const host = normaliseHost(rawHost);
      const recordedAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectHostLabels(caller.targetId).pipe(
              Effect.mapError(lift("host_scope_labels", host)),
            );
            if (!existing.some((row) => row.host === host)) {
              return yield* new MutationError({
                reason: "invalid",
                detail: `no hand label on '${host}' for target ${caller.targetId}; nothing was cleared`,
                absent: true,
              });
            }
            yield* sql`DELETE FROM host_scope_labels
                WHERE target_id = ${caller.targetId} AND host = ${host}`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            yield* appendEvent({
              kind: "scope.host.label.cleared",
              targetId: caller.targetId,
              callerScope: caller.callerScope,
              intentId: null,
              attemptId: null,
              operation: "clear_host_scope_label",
              operationId: null,
              subjectId: host,
              payload: { host },
              recordedAt,
            });
            return { host };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /**
   * Sets or replaces the label on one asset.
   *
   * Refuses an asset that is not this target's, in the instructive register the anchoring
   * refusal uses: the foreign key would catch an id that is nothing at all, but it cannot
   * catch another engagement's asset id, and labelling one of those would be a decision
   * recorded against the wrong client.
   */
  const setAssetScopeLabel = Effect.fn("ObservationStore.setAssetScopeLabel")(
    function* (
      caller: HostContext,
      input: {
        readonly assetId: string;
        readonly state: ScopeLabelState;
        readonly reason?: string | null;
      },
    ) {
      const recordedAt = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const asset = yield* findAssetForLabel(input.assetId).pipe(
              Effect.mapError(lift("assets", input.assetId)),
            );
            if (
              Option.isNone(asset) ||
              asset.value.target_id !== caller.targetId
            ) {
              return yield* new MutationError({
                reason: "invalid",
                detail: `asset '${input.assetId}' is not an asset of target ${caller.targetId}, so no label was set`,
                absent: true,
              });
            }
            yield* sql`INSERT INTO asset_scope_labels (
                asset_id, state, reason, set_by, set_at
              ) VALUES (
                ${input.assetId}, ${input.state}, ${input.reason ?? null},
                ${caller.callerScope}, ${recordedAt}
              )
              ON CONFLICT(asset_id) DO UPDATE SET
                state = excluded.state,
                reason = excluded.reason,
                set_by = excluded.set_by,
                set_at = excluded.set_at`.pipe(
              Effect.mapError(asDatabaseError("transaction")),
            );
            yield* appendEvent({
              kind: "scope.asset.labelled",
              targetId: caller.targetId,
              callerScope: caller.callerScope,
              intentId: null,
              attemptId: null,
              operation: "set_asset_scope_label",
              operationId: null,
              subjectId: input.assetId,
              payload: {
                assetId: input.assetId,
                identity: asset.value.identity,
                state: input.state,
                reason: input.reason ?? null,
              },
              recordedAt,
            });
            return {
              assetId: input.assetId,
              state: input.state,
              reason: input.reason ?? null,
              setBy: caller.callerScope,
              setAt: recordedAt,
            } satisfies AssetScopeLabel;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error,
          ),
        );
    },
  );

  /** Clears the label on one asset, so its host's label or the entries decide it again. */
  const clearAssetScopeLabel = Effect.fn(
    "ObservationStore.clearAssetScopeLabel",
  )(function* (caller: HostContext, assetId: string) {
    const recordedAt = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const asset = yield* findAssetForLabel(assetId).pipe(
            Effect.mapError(lift("assets", assetId)),
          );
          if (
            Option.isNone(asset) ||
            asset.value.target_id !== caller.targetId
          ) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `asset '${assetId}' is not an asset of target ${caller.targetId}; nothing was cleared`,
              absent: true,
            });
          }
          const labels = yield* selectAssetLabels(caller.targetId).pipe(
            Effect.mapError(lift("asset_scope_labels", assetId)),
          );
          if (!labels.some((row) => row.asset_id === assetId)) {
            return yield* new MutationError({
              reason: "invalid",
              detail: `no hand label on asset '${assetId}'; nothing was cleared`,
              absent: true,
            });
          }
          yield* sql`DELETE FROM asset_scope_labels
              WHERE asset_id = ${assetId}`.pipe(
            Effect.mapError(asDatabaseError("transaction")),
          );
          yield* appendEvent({
            kind: "scope.asset.label.cleared",
            targetId: caller.targetId,
            callerScope: caller.callerScope,
            intentId: null,
            attemptId: null,
            operation: "clear_asset_scope_label",
            operationId: null,
            subjectId: assetId,
            payload: { assetId },
            recordedAt,
          });
          return { assetId };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SqlError"
            ? asDatabaseError("transaction")(error)
            : error,
        ),
      );
  });

  const CountsRow = Schema.Struct({
    goals: Schema.Int,
    intents: Schema.Int,
    attempts: Schema.Int,
    unsettled_attempts: Schema.Int,
    observations: Schema.Int,
    assets: Schema.Int,
    events: Schema.Int,
  });

  /**
   * One statement, seven scalar subqueries.
   *
   * It is one round trip rather than seven because every number is read for the same
   * screen at the same moment, and seven statements could not see the same snapshot of
   * the file without a transaction — which would take SQLite's single write lock for a
   * read nobody is writing against. `COUNT(*)` on a table with no `WHERE` is answered
   * from the table itself; the only predicate here is the unsettled one, which has
   * `attempts_status_idx` behind it.
   */
  const selectCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: CountsRow,
    execute: () =>
      sql`SELECT
            (SELECT COUNT(*) FROM goals) AS goals,
            (SELECT COUNT(*) FROM intents) AS intents,
            (SELECT COUNT(*) FROM attempts) AS attempts,
            (SELECT COUNT(*) FROM attempts
              WHERE status IN ('running', 'uncertain')) AS unsettled_attempts,
            -- Every record, a dismissed positive included: the Observations page lists
            -- them all, and the rail's count is that list's (round obev).
            (SELECT COUNT(*) FROM observations /* operator read: dismissed included */) AS observations,
            (SELECT COUNT(*) FROM assets) AS assets,
            (SELECT COUNT(*) FROM events) AS events`,
  });

  /**
   * How much this target's file holds, for the header of its own screen.
   *
   * Read-only and transaction-free, which is what makes it safe to call on every open:
   * it takes no write lock, so it cannot be the thing that blocks a worker mid-write on
   * the same file. The counts are a snapshot and are not claimed to be anything else —
   * by the time they reach a browser a running attempt may have added to them.
   */
  const counts = Effect.fn("ObservationStore.counts")(function* () {
    const row = yield* selectCounts().pipe(
      Effect.mapError(lift("sqlite_schema", "counts")),
    );
    return {
      goals: row.goals,
      intents: row.intents,
      attempts: row.attempts,
      unsettledAttempts: row.unsettled_attempts,
      observations: row.observations,
      assets: row.assets,
      events: row.events,
    } satisfies StoredCounts;
  });

  // Everything but the create-time resolution, which only `openGoal` above calls.
  const goalSettingsOperations: Omit<
    typeof settingsOperations,
    "resolveForNewGoal"
  > = {
    goalDefaults: settingsOperations.goalDefaults,
    saveGoalDefaults: settingsOperations.saveGoalDefaults,
    goalSettings: settingsOperations.goalSettings,
    saveGoalSettings: settingsOperations.saveGoalSettings,
    resetGoalSettings: settingsOperations.resetGoalSettings,
    saveGoalSettingsAsDefaults: settingsOperations.saveGoalSettingsAsDefaults,
    setGoalPinned: settingsOperations.setGoalPinned,
  };

  /** A worker's reports and their review (`reportStore.ts`, findings loop F6b-1). */
  const reportOperations = yield* makeReportOperations({
    appendEvent,
    checkAttemptAuthority,
    sessionAttempts,
  });

  return ObservationStore.of({
    ...goalSettingsOperations,
    ...agentSetOperations,
    ...briefSetOperations,
    ...skillSetOperations,
    ...factOperations,
    findingSummaries: findingOperations.findingSummaries,
    findingsForTarget: findingOperations.findingsForTarget,
    findingProofs: findingOperations.findingProofs,
    findingDetail,
    updateFinding: findingOperations.updateFinding,
    withdrawFinding: findingOperations.withdrawFinding,
    recordReport: findingOperations.recordReport,
    ...goalReadsOperations,
    ...constraintOperations,
    surfaceNodeOrder: surfaceOperations.surfaceNodeOrder,
    surfaceTree: surfaceOperations.surfaceTree,
    surfaceNodePaths: surfaceOperations.surfaceNodePaths,
    assetNodes: surfaceOperations.assetNodes,
    resolveSurfacePath: surfaceOperations.resolveSurfacePath,
    surfaceLinksForGoal: surfaceOperations.surfaceLinksForGoal,
    resolveSurfaceNodes: surfaceOperations.resolveSurfaceNodes,
    intentNodePaths: surfaceOperations.intentNodePaths,
    intentNodesForGoal: surfaceOperations.intentNodesForGoal,
    surfaceStructure: surfaceOperations.surfaceStructure,
    surfaceCounts: surfaceOperations.surfaceCounts,
    nodeObservations: surfaceOperations.nodeObservations,
    observationPlacement: surfaceOperations.observationPlacement,
    targetContexts: contextOperations.targetContexts,
    withdrawConnection: contextOperations.withdrawConnection,
    connectionObservations: contextOperations.connectionObservations,
    ...permissionOperations,
    observationNodeCandidates,
    moveObservation,
    mergePlaces: surfaceOperations.mergePlaces,
    mergeSurfaceNodes: surfaceOperations.mergeSurfaceNodes,
    splitSurfaceTemplate: surfaceOperations.splitSurfaceTemplate,
    roundStages: chainOperations.roundStages,
    roundStagesFor: chainOperations.roundStagesFor,
    roundDraftsFor: chainOperations.roundDraftsFor,
    roundNotesFor: channelOperations.roundNotesFor,
    roundSteersFor,
    roundPageForGoal,
    stageMessage: chainOperations.stageMessage,
    startStage: chainOperations.startStage,
    bindStageSession: chainOperations.bindStageSession,
    finishStage: chainOperations.finishStage,
    reopenStage: chainOperations.reopenStage,
    recordSafetyStop: chainOperations.recordSafetyStop,
    roundDrafts: chainOperations.roundDrafts,
    saveDraft: chainOperations.saveDraft,
    appendSuggestion: chainOperations.appendSuggestion,
    plannerQuestions: channelOperations.plannerQuestions,
    briefingQuestions: channelOperations.briefingQuestions,
    // Nobody answers in YOLO mode (round yolo1): refused, saying what to do instead.
    askOperator: (writer, input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (yield* decidesForOperator(writer))
              return yield* new ChannelWriteRefused({
                reason: "nobody_answers",
                detail:
                  "this goal is in YOLO mode, so nobody answers questions, and this one was NOT asked. Decide it yourself now: take the answer the evidence supports best, plan by it, and write down what you assumed — in the note of the intent that rests on it, or in your rationale. When only the operator could know it, a login for example, plan the work that does not need it.",
              });
            return yield* channelOperations.askOperator(writer, input);
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SqlError"
              ? asDatabaseError("transaction")(error)
              : error._tag === "StoredRowError"
                ? new DatabaseError({
                    operation: "query",
                    reason: error.message,
                    cause: error,
                  })
                : error,
          ),
        ),
    answerQuestion: channelOperations.answerQuestion,
    reopenQuestion: channelOperations.reopenQuestion,
    dismissQuestion: channelOperations.dismissQuestion,
    plannerNotes: channelOperations.plannerNotes,
    waitingNotes: channelOperations.waitingNotes,
    sendNote: channelOperations.sendNote,
    roundNotes: channelOperations.roundNotes,
    resolveNote: channelOperations.resolveNote,
    ...workerChainOperations,
    recordAttemptSafetyStop: attemptCheckOperations.recordAttemptSafetyStop,
    recordAttemptCheck: attemptCheckOperations.recordAttemptCheck,
    openAttemptCheckRun: attemptCheckOperations.openAttemptCheckRun,
    closeAttemptCheckRun: attemptCheckOperations.closeAttemptCheckRun,
    attemptCheckRuns: attemptCheckOperations.attemptCheckRuns,
    judgeWorker,
    ...goalLoopOperations,
    // With the constraints retired since then (surface tree ST3b-2): the goal loop's
    // module does not read the surface tree, which a constraint's node path needs.
    whatChangedSince: (goalId: string, before?: string) =>
      Effect.gen(function* () {
        const changed = yield* goalLoopOperations.whatChangedSince(
          goalId,
          before,
        );
        const constraintsRetired =
          yield* constraintOperations.constraintsRetiredSince(
            goalId,
            changed.since?.briefedAt ?? 0,
          );
        // And the pauses the operator ended, and the attempts a constraint ended (round
        // savepause1): what a round looks at before it pauses the goal.
        const from = changed.since?.briefedAt ?? 0;
        const pauses = yield* goalPauseOperations.pausesResumedSince(
          goalId,
          from,
        );
        const constraintStops = yield* goalPauseOperations.constraintStopsSince(
          goalId,
          from,
        );
        const lastResumedAt = yield* goalPauseOperations.lastResumedAt(goalId);
        const told: StoredWhatChanged = {
          ...changed,
          ...(lastResumedAt === undefined ? {} : { lastResumedAt }),
          ...(constraintsRetired.length === 0 ? {} : { constraintsRetired }),
          ...(pauses.length === 0 ? {} : { pauses }),
          ...(constraintStops.length === 0 ? {} : { constraintStops }),
        };
        return told;
      }),
    ...windDownOperations,
    ...compactionOperations,
    ...goalSessionOperations,
    closeDraft,
    setIntentOrder,
    withdrawIntent,
    reopenIntent,
    approveIntent,
    counts,
    recentRecoveries,
    seedAttempt,
    recordAsset,
    importAsset,
    addIntent,
    addRoundIntent,
    proposeRoundIntent,
    openGoal,
    endGoal,
    editGoal,
    setGoalPaused,
    goals,
    loadGoal,
    claimIntent,
    releaseIntent,
    intentsForGoal,
    intent,
    rejectIntent,
    releaseOrphanedClaims,
    eventsAfter,
    attemptEvents,
    pendingRequests,
    continuationRequests,
    enqueueContinuation,
    claimContinuation,
    settleContinuation,
    anchorsForIntent,
    assets,
    assetsWithScope,
    assetObservations,
    testedAssetsForGoal,
    targetScope,
    scopeStateOfHost,
    addScopeEntry,
    removeScopeEntry,
    setHostScopeLabel,
    clearHostScopeLabel,
    setAssetScopeLabel,
    clearAssetScopeLabel,
    discoveriesOfAsset,
    importsOfAsset,
    settleAttempt,
    bindSessionToAttempt,
    recordObservation,
    beginTriage,
    settleTriage,
    voidResentTriage,
    ...triageOperations,
    ...reportOperations,
    recordAttemptEnd,
    beginAttemptEnd,
    recordRecovery,
    openReplacementAttempt,
    observationsForIntent,
    dimensionLinksForIntent,
    dimensionsForIntent,
    dimensionSchedulesForIntent,
    observationsForGoal,
    targetObservationsPage,
    targetObservationDetail,
    eventsPage,
    dimensionLinksForGoal,
    dimensionsForGoal,
    dimensionText,
    dimensionSchedulesForGoal,
    currentSequence,
    currentEventSequence,
    loadIntent,
    loadAttempt,
    unsettledAttempts,
    runningWorkers,
    replacedAttemptIds,
    recoveriesForAttempt,
    plannerLineage,
    recordPlannerLineage,
    callerAuthority,
    openRound,
    loadRound,
    roundsForGoal,
    roundsLeftRunning,
    bindSessionToRound,
    settleRound,
    supersedeRound,
    recordRoundDisposition,
    recordRoundPause,
    openPause: goalPauseOperations.openPause,
    decideWaiting,
    yoloOf: yoloOperations.yoloOf,
    goalsInYolo: yoloOperations.goalsInYolo,
    turnOnYolo: yoloOperations.turnOnYolo,
    turnOffYolo: yoloOperations.turnOffYolo,
    waitingItems: yoloOperations.waitingItems,
    roundWaitingItems,
    yoloRoundDue: yoloOperations.yoloRoundDue,
    decisionsOf: yoloOperations.decisionsOf,
    markUnchecked: yoloOperations.markUnchecked,
    yoloRequest: yoloOperations.requestById,
    openYoloRequest: yoloOperations.openYoloRequest,
    settleYoloRequest: yoloOperations.settleYoloRequest,
    pendingYoloRequests: yoloOperations.pendingYoloRequests,
    openYoloRequestOf: yoloOperations.openRequestOf,
    untoldYoloRequests: yoloOperations.untoldYoloRequests,
    markYoloRequestTold: yoloOperations.markYoloRequestTold,
    recordStageCheck,
    judgePlanningAgent,
    mainAgentRecords,
    recordRoundSteer,
    steerReceipt,
    queueRoundSteer,
    queuedSteersOf,
    roundSteers,
    goalSteers,
    steerByMessage,
    markSteersDelivered,
    markSteersNotDelivered,
    goalSession,
    openConversationTurn,
    settleConversationTurn,
    openConversationTurns,
    goalSessionsForTarget,
    workerSessionsForTarget,
    plannerSessionsForTarget,
    stageSessionsForTarget,
    importSessions,
    recordImportSession,
    recordImportPages,
    recordImportSessionModel,
    confirmImportSession,
    endImportSession,
    importSessionEnd,
    importSession,
    attemptsForGoal,
    attemptsForIntent,
    markIntentRead,
    unreadLinkedIntents,
    findingLinksForGoal,
  });
});

/**
 * The status and disposition one harness answer produces for an attempt in a given
 * state, with no database access.
 *
 * Pulled out as a pure function because it is the part worth reading on its own: every
 * no-regression and fencing rule the store enforces is visible here in one place, and a
 * test can enumerate the state space without a connection.
 */
export const decideRecovery = (
  current: AttemptExecutionStatus,
  proposed: AttemptExecutionStatus,
): {
  readonly status: AttemptExecutionStatus;
  readonly disposition: RecoveryDisposition;
  readonly revokeAuthority: boolean;
} => {
  if (isFinalAttemptStatus(current)) {
    return {
      status: current,
      disposition: "already_final",
      revokeAuthority: false,
    };
  }
  if (current === "uncertain") {
    if (proposed === "running") {
      return {
        status: "uncertain",
        disposition: "unresumable",
        revokeAuthority: false,
      };
    }
    if (proposed === "uncertain") {
      return {
        status: "uncertain",
        disposition: "uncertain",
        revokeAuthority: false,
      };
    }
    return { status: proposed, disposition: "refined", revokeAuthority: false };
  }
  // current === "running"
  if (proposed === "running") {
    return {
      status: "running",
      disposition: "still_running",
      revokeAuthority: false,
    };
  }
  return {
    status: proposed,
    disposition: proposed === "uncertain" ? "uncertain" : "settled",
    revokeAuthority: true,
  };
};

/**
 * Which provider and model a session's row recorded (`provider_id`, `model_id`): the
 * harness's split of the model it was started on (`AgentHarness.modelProvenance`). Agent
 * sessions puts it back together as the model was chosen (bug-forge 7): a Claude Code
 * instance's `model_id` alone, Pi's `provider/model`.
 */
export interface SessionProvenance {
  readonly providerId: string;
  readonly modelId: string;
}

/** A stored stage kind as a role; an unknown one reads as a challenger, as it always did. */
const stageKindOf = (kind: string): StageKind =>
  kind === "main" ||
  kind === "butler" ||
  kind === "evaluator" ||
  kind === "fallback"
    ? kind
    : "challenger";

/** One planner stage session, as Agent sessions lists it (goal port D1). */
export interface StoredStageSession {
  readonly roundId: string;
  /** The round's place within its goal, 1-based, as the round list numbers it. */
  readonly roundNumber: number;
  readonly roundStatus: string;
  readonly stage: number;
  readonly role: StageKind;
  readonly definitionId: string;
  readonly harnessSessionId: string;
  readonly harnessInstanceId: string | null;
  /**
   * What the stage's session ran with: its role's `ROLE_PERMISSIONS` entry on its driver,
   * recorded at its start (Follow-ups L, migration 0058). Null for a stage from before.
   */
  readonly permissions: string | null;
  /** `provider/model`, or null when the stage recorded none. */
  readonly model: string | null;
  /** The same two halves apart, for Agent sessions' spelling (`chosenModel`). */
  readonly provenance: SessionProvenance | null;
  /** The stage's own status: running, done, skipped, interrupted. */
  readonly status: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly goalId: string;
  readonly goalName: string;
}

/** One observation in full for the Observations page's panel (A17, round obev). */
export interface StoredObservationDetail {
  readonly row: TargetObservationRow;
  readonly observation: Observation;
  readonly dimensions: readonly ObservationDimensionView[];
  readonly assets: readonly ObservationAssetView[];
  /** The node its worker placed it on, by path, or null (round ptree). */
  readonly placedOn: string | null;
  readonly triage: StoredTriage | undefined;
  readonly intent: { readonly intentId: string; readonly question: string };
  readonly attempt: {
    readonly attemptId: string;
    readonly definitionId: string | null;
    readonly running: boolean;
  };
}

/** One event as the Event log reads it (A18, round obev): the row, its payload parsed. */
export interface StoredEventRow {
  readonly eventId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly callerScope: string | null;
  readonly intentId: string | null;
  readonly attemptId: string | null;
  readonly subjectId: string;
  readonly recordedAt: number;
}

/** One page of the Event log, with the names its rows link to. */
export interface StoredEventsPage {
  readonly events: readonly StoredEventRow[];
  readonly total: number;
  readonly all: number;
  readonly page: number;
  readonly pageSize: number;
  readonly goals: ReadonlyMap<string, string>;
  readonly intents: ReadonlyMap<
    string,
    { readonly question: string; readonly goalId: string }
  >;
  readonly attempts: ReadonlyMap<
    string,
    {
      readonly definitionId: string | null;
      readonly intentId: string;
      readonly goalId: string | null;
    }
  >;
  readonly observations: ReadonlyMap<string, number>;
  readonly rounds: ReadonlyMap<
    string,
    { readonly goalId: string; readonly number: number }
  >;
}

export class ObservationStore extends Context.Service<
  ObservationStore,
  Omit<GoalSettingsOperations, "resolveForNewGoal"> &
    AgentSetOperations &
    BriefSetOperations &
    SkillSetOperations &
    FactOperations &
    FindingOperations &
    GoalReadsOperations &
    ConstraintOperations &
    Omit<
      SurfaceOperations,
      | "placeAsset"
      | "linkObservationNodes"
      | "dimensionNode"
      | "declarationConflict"
      | "nodePath"
      | "releaseNode"
      | "writeIntentNodes"
      | "copyIntentNodes"
      | "placementCandidates"
      | "keptPath"
      | "placeObservation"
      | "placementReceipt"
      | "observationWayIn"
      | "recordedNode"
    > &
    Pick<
      ContextOperations,
      "targetContexts" | "withdrawConnection" | "connectionObservations"
    > &
    PermissionOperations &
    TriageOperations &
    ReportOperations &
    Omit<ChainOperations, "insertStages" | "closeOpenStages"> &
    Omit<
      PlannerChannelOperations,
      "takeNotes" | "unresolvedRoundNotes" | "answerForOperator"
    > &
    WorkerChainOperations &
    Omit<AttemptCheckOperations, "writeAttemptCheckWithin"> &
    GoalLoopOperations &
    WindDownOperations &
    CompactionOperations &
    GoalSessionOperations & {
      /**
       * Closes a draft instead of promoting it, as the round's main agent (goal-loop slice
       * 4a): records an intent `closed_by_planner` from the draft's thesis, citing attempts
       * already in the graph and the conditions they tested. Not a test result; the operator
       * can reopen it. Receipt-keyed on the operation id.
       */
      readonly closeDraft: (
        caller: CallerContext,
        input: CloseDraftInput,
      ) => Effect.Effect<
        { readonly intentId: string; readonly replayed: boolean },
        MutationError | ChainWriteRefused | DatabaseError | StoredRowError
      >;
      /**
       * Saves the order a goal's waiting intents start in, as the main agent (round
       * intentorder): the whole list, replacing the last one; an empty list clears it.
       * Refuses ids that are no intent of the goal and ids listed twice; skips, and says so,
       * one that no longer waits. Receipt-keyed on the operation id.
       */
      readonly setIntentOrder: (
        caller: CallerContext,
        input: SetIntentOrderInput,
      ) => Effect.Effect<
        SetIntentOrderResult,
        | MutationError
        | ChainWriteRefused
        | RoundIntentRefused
        | DatabaseError
        | StoredRowError
      >;
      /**
       * Withdraws an open intent that waits to start, as the main agent (round intentorder):
       * it becomes `closed_by_planner` with the reason. One transaction that either finds it
       * open or refuses, so an intent is started or withdrawn, never both; the operator can
       * reopen it. Receipt-keyed on the operation id.
       */
      readonly withdrawIntent: (
        caller: CallerContext,
        input: WithdrawIntentInput,
      ) => Effect.Effect<
        { readonly intentId: string; readonly replayed: boolean },
        | MutationError
        | ChainWriteRefused
        | RoundIntentRefused
        | DatabaseError
        | StoredRowError
      >;
      /** Reopens an intent the planner closed, as the operator: it becomes `open`. */
      readonly reopenIntent: (
        host: HostContext,
        intentId: string,
      ) => Effect.Effect<void, MutationError | DatabaseError | StoredRowError>;
      /** Approves a `proposed` intent, as the operator: it becomes `open`. */
      readonly approveIntent: (
        host: HostContext,
        intentId: string,
      ) => Effect.Effect<void, MutationError | DatabaseError | StoredRowError>;
      /** How much this file holds. One read-only statement, no transaction. */
      readonly counts: () => Effect.Effect<
        StoredCounts,
        DatabaseError | StoredRowError
      >;
      readonly seedAttempt: (
        input: SeedInput,
      ) => Effect.Effect<AttemptAuthority, DatabaseError | StoredRowError>;
      readonly recordAsset: (
        caller: CallerContext,
        input: RecordAssetInput,
      ) => Effect.Effect<
        RecordAssetResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Records one asset the scope importer read off a program page, under the operator's
       * own authority and with no intent or attempt in sight (D14).
       *
       * Same asset identity as {@link recordAsset} and a provenance row in `asset_imports`
       * instead of `asset_discoveries`. `conflict` is the reused `operationId`, `invalid` is
       * an identity refusal; see the implementation for why it queues no enrichment.
       */
      readonly importAsset: (
        caller: HostContext,
        input: ImportAssetInput,
      ) => Effect.Effect<
        ImportAssetResult,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly addIntent: (
        host: HostContext,
        input: AddIntentInput,
      ) => Effect.Effect<
        AddIntentResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * The same write under a planner round's own authority, with the three refusals only
       * a round can earn. Wraps {@link addIntent}'s transaction body; see the
       * implementation.
       */
      readonly addRoundIntent: (
        caller: CallerContext,
        input: AddIntentInput,
        promotion?: RoundPromotionInput,
      ) => Effect.Effect<
        AddIntentResult & {
          /** The round's budget, from its row. */
          readonly budget: number;
          /** How many intents it has now added, this one included. */
          readonly intentsAdded: number;
        },
        | MutationError
        | RoundIntentRefused
        | IntentKindRefused
        | ChainWriteRefused
        | DatabaseError
        | StoredRowError
      >;
      /**
       * A round's side-quest proposal (findings loop F8b). `whenNew` refuses a proposal that
       * would be new — after a retry and a known question are answered. See the implementation.
       */
      readonly proposeRoundIntent: <E = never>(
        caller: CallerContext,
        input: AddIntentInput,
        why: string,
        whenNew?: Effect.Effect<void, E>,
        /** The draft of this round it came from (F8b fix 2): linked to a new proposal. */
        draftId?: string | null,
      ) => Effect.Effect<
        ProposeIntentResult,
        | E
        | MutationError
        | RoundIntentRefused
        | IntentKindRefused
        | ChainWriteRefused
        | DatabaseError
        | StoredRowError
      >;
      /**
       * Creates a goal, receipt-keyed like {@link addIntent}. See the implementation for
       * the refusals.
       */
      readonly openGoal: (
        host: HostContext,
        input: OpenGoalInput,
      ) => Effect.Effect<
        OpenGoalResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Ends a goal once, recording who and why. Records state only: it interrupts nothing.
       */
      readonly endGoal: (
        host: HostContext,
        input: EndGoalInput,
      ) => Effect.Effect<
        EndGoalResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Saves a goal agent's edit of its goal's definition (round goaldef): title, ending
       * criteria, "Ends on a finding". No event and no version. An ended goal is refused.
       */
      readonly editGoal: (
        caller: CallerContext,
        edit: GoalEdit,
      ) => Effect.Effect<
        StoredGoal,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Pauses a running goal or resumes a paused one. Paused: no new planner rounds, no new
       * attempts. Idempotent; an ended goal is refused. See the implementation.
       */
      readonly setGoalPaused: (
        host: HostContext,
        goalId: string,
        paused: boolean,
      ) => Effect.Effect<
        { readonly changed: boolean; readonly first: boolean },
        MutationError | DatabaseError | StoredRowError
      >;
      /** Every goal in this file with its counts, newest first. Read-only. */
      readonly goals: () => Effect.Effect<
        readonly StoredGoal[],
        DatabaseError | StoredRowError
      >;
      readonly loadGoal: (
        goalId: string,
      ) => Effect.Effect<
        StoredGoal | undefined,
        DatabaseError | StoredRowError
      >;
      /**
       * Takes an open intent for one attempt in a single statement, or refuses naming why.
       * The refusal names the attempt already holding it. See the implementation.
       */
      readonly claimIntent: (
        host: HostContext,
        intentId: string,
        attemptId: string,
        mode?: ClaimMode,
      ) => Effect.Effect<
        ClaimResult,
        ClaimRefused | DatabaseError | StoredRowError
      >;
      /**
       * Gives a claimed intent back for a run that never settled an attempt. `heldBy`
       * restricts it to a claim that attempt still holds.
       */
      readonly releaseIntent: (
        intentId: string,
        settledStatus: string,
        heldBy?: string,
      ) => Effect.Effect<void, DatabaseError | StoredRowError>;
      /** Every intent under a goal, oldest first, with anchors and attempt counts. Read-only. */
      readonly intentsForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly StoredIntent[],
        DatabaseError | StoredRowError
      >;
      /** One intent by id, or `undefined`. */
      readonly intent: (
        intentId: string,
      ) => Effect.Effect<
        StoredIntent | undefined,
        DatabaseError | StoredRowError
      >;
      /**
       * Rejects a proposed or open intent once, as the operator, recording why (slice 5a).
       * Refuses any other status.
       */
      readonly rejectIntent: (
        host: HostContext,
        input: RejectIntentInput,
      ) => Effect.Effect<
        RejectIntentResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Startup only: gives back claims held by an attempt that does not exist or is not
       * running, as `open`, with an `intent.released` event each. See the implementation for
       * why it may not run while starts are in flight.
       */
      readonly releaseOrphanedClaims: () => Effect.Effect<
        readonly ReleasedClaim[],
        DatabaseError | StoredRowError
      >;
      readonly eventsAfter: (
        after?: number,
        limit?: number,
      ) => Effect.Effect<
        readonly RecordedEvent[],
        DatabaseError | StoredRowError
      >;
      /** One attempt's own events, oldest first: the newest `limit`, and how many in all. */
      readonly attemptEvents: (
        attemptId: string,
        limit?: number,
      ) => Effect.Effect<
        { readonly events: readonly RecordedEvent[]; readonly total: number },
        DatabaseError | StoredRowError
      >;
      readonly pendingRequests: () => Effect.Effect<
        readonly OutboxEntry[],
        DatabaseError | StoredRowError
      >;
      /**
       * The continuation requests the restart dispatcher reads (S7): the `pending` ones to
       * send, the `in_flight` ones a dead process left a lease on, and — with `since` — the
       * ones the chain cap counts. `cancelled` rows are excluded unless asked for.
       */
      readonly continuationRequests: (filter?: {
        readonly status?: "pending" | "in_flight" | undefined;
        readonly since?: number | undefined;
        readonly includeCancelled?: boolean | undefined;
      }) => Effect.Effect<
        readonly OutboxEntry[],
        DatabaseError | StoredRowError
      >;
      /**
       * Records that a continuation is owed and queues it, in one transaction: the
       * `agent.continuation.requested` event and the `agent.continue` outbox row it explains.
       */
      readonly enqueueContinuation: (input: {
        readonly targetId: string;
        readonly subjectId: string;
        readonly payload: Record<string, unknown>;
      }) => Effect.Effect<
        {
          readonly outboxId: string;
          readonly sequence: number;
          readonly eventId: string;
          readonly requestedAt: number;
        },
        DatabaseError | StoredRowError
      >;
      /** Takes a lease on one continuation request, or answers `false`. */
      readonly claimContinuation: (input: {
        readonly outboxId: string;
        readonly leaseOwner: string;
        readonly leaseFor: number;
      }) => Effect.Effect<boolean, DatabaseError>;
      /** Records what became of one continuation request. Guarded to `in_flight`. */
      readonly settleContinuation: (input: {
        readonly outboxId: string;
        readonly status: "succeeded" | "failed" | "cancelled";
        readonly detail?: string | undefined;
      }) => Effect.Effect<boolean, DatabaseError>;
      readonly anchorsForIntent: (
        intentId: string,
      ) => Effect.Effect<readonly string[], DatabaseError | StoredRowError>;
      readonly assets: () => Effect.Effect<
        readonly StoredAsset[],
        DatabaseError | StoredRowError
      >;
      /**
       * Every asset with its effective scope state: the D5 ladder, in one read.
       *
       * The only read that answers "is this in scope", and no caller should assemble the
       * ladder from the parts. A second implementation of it is the anti-goal about two
       * code paths that can disagree.
       */
      readonly assetsWithScope: (targetId: string) => Effect.Effect<
        readonly {
          readonly asset: StoredAssetWithProvenance;
          readonly scope: ScopeState;
        }[],
        DatabaseError | StoredRowError
      >;
      /** Each asset's linked observations, newest first (goal port G1). */
      readonly assetObservations: (
        targetId: string,
      ) => Effect.Effect<
        ReadonlyMap<string, AssetObservations>,
        DatabaseError | StoredRowError
      >;
      /** The assets a goal's observations linked as tested (goal port G1). */
      readonly testedAssetsForGoal: (
        goalId: string,
      ) => Effect.Effect<ReadonlySet<string>, DatabaseError | StoredRowError>;
      /** One target's entries and both label sets, for the prompt block and the view. */
      readonly targetScope: (targetId: string) => Effect.Effect<
        {
          readonly entries: readonly ScopeEntry[];
          readonly hostLabels: readonly HostScopeLabel[];
          /**
           * Each asset label with the identity and host of the asset it sits on.
           *
           * The prompt block names a labelled asset by its identity, and the join that
           * bounds this read to one target already carries both, so neither needs a second
           * read and neither can disagree with the row.
           */
          readonly assetLabels: readonly {
            readonly label: AssetScopeLabel;
            readonly identity: string;
            readonly host: string;
          }[];
        },
        DatabaseError | StoredRowError
      >;
      /** One host's or address's effective state, where there is no asset row for it. */
      readonly scopeStateOfHost: (
        targetId: string,
        host: string,
      ) => Effect.Effect<ScopeState, DatabaseError | StoredRowError>;
      /**
       * Adds one entry, idempotently, or refuses it.
       *
       * `invalid` is a normalisation refusal and `conflict` is D2's direct contradiction.
       * An entry that already exists returns `created: false` and writes nothing.
       */
      readonly addScopeEntry: (
        caller: HostContext,
        input: {
          readonly effect: ScopeEffect;
          readonly kind: ScopeKind;
          readonly value: string;
          readonly source: ScopeEntrySource;
          readonly note?: string | null;
        },
      ) => Effect.Effect<
        { readonly entry: ScopeEntry; readonly created: boolean },
        MutationError | DatabaseError | StoredRowError
      >;
      readonly removeScopeEntry: (
        caller: HostContext,
        entryId: string,
      ) => Effect.Effect<
        ScopeEntry,
        MutationError | DatabaseError | StoredRowError
      >;
      /** Sets or replaces one host's label. Covers every asset on it, now and later. */
      readonly setHostScopeLabel: (
        caller: HostContext,
        input: {
          readonly host: string;
          readonly state: ScopeLabelState;
          readonly reason?: string | null;
        },
      ) => Effect.Effect<
        HostScopeLabel,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly clearHostScopeLabel: (
        caller: HostContext,
        host: string,
      ) => Effect.Effect<
        { readonly host: string },
        MutationError | DatabaseError | StoredRowError
      >;
      /** Sets or replaces one asset's label, which beats its host's. */
      readonly setAssetScopeLabel: (
        caller: HostContext,
        input: {
          readonly assetId: string;
          readonly state: ScopeLabelState;
          readonly reason?: string | null;
        },
      ) => Effect.Effect<
        AssetScopeLabel,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly clearAssetScopeLabel: (
        caller: HostContext,
        assetId: string,
      ) => Effect.Effect<
        { readonly assetId: string },
        MutationError | DatabaseError | StoredRowError
      >;
      readonly discoveriesOfAsset: (
        assetId: string,
      ) => Effect.Effect<
        readonly StoredAssetDiscovery[],
        DatabaseError | StoredRowError
      >;
      /** Every import of one asset: the other half of its provenance (D14). */
      readonly importsOfAsset: (
        assetId: string,
      ) => Effect.Effect<
        readonly StoredAssetImport[],
        DatabaseError | StoredRowError
      >;
      readonly settleAttempt: (
        attemptId: string,
        status: AttemptTerminalStatus,
      ) => Effect.Effect<AttemptSettlement, DatabaseError | StoredRowError>;
      readonly bindSessionToAttempt: (
        attemptId: string,
        harnessSessionId: string,
      ) => Effect.Effect<string, DatabaseError>;
      readonly recordObservation: (
        caller: CallerContext,
        input: RecordObservationInput,
      ) => Effect.Effect<
        RecordObservationResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /** A worker moves one of its observations to another node (round ptree). */
      readonly moveObservation: (
        caller: CallerContext,
        input: { readonly observationId: string; readonly node: string },
      ) => Effect.Effect<
        MoveObservationResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /** The nodes an observation listing these assets may be placed on (round ptree). */
      readonly observationNodeCandidates: (
        targetId: string,
        assets: readonly ObservationAssetInput[],
      ) => Effect.Effect<readonly string[], DatabaseError | StoredRowError>;
      /** A positive's claim persisted as triage running (findings loop F4). */
      readonly beginTriage: (
        caller: CallerContext,
        input: RecordObservationInput,
      ) => Effect.Effect<
        TriageBegun,
        MutationError | DatabaseError | StoredRowError
      >;
      /** What a running claim's triage came to, written once (findings loop F4). */
      readonly settleTriage: (
        triageId: string,
        outcome:
          | { readonly status: "valid"; readonly reason: string | null }
          | {
              readonly status: "pending";
              readonly cause: TriageCause;
              readonly reason: string | null;
            }
          | { readonly status: "dismissed"; readonly reason: string },
        kept?: string,
      ) => Effect.Effect<
        TriageSettled,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly voidResentTriage: (
        triageId: string,
      ) => Effect.Effect<
        string | undefined,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly recordAttemptEnd: (
        caller: CallerContext,
        input: EndAttemptInput,
      ) => Effect.Effect<
        EndAttemptResult,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * `end_attempt` where a triager runs (findings loop F5): a positive fact-check or
       * verification result is opened as a claim to triage instead of written.
       */
      readonly beginAttemptEnd: (
        caller: CallerContext,
        input: EndAttemptInput,
      ) => Effect.Effect<
        AttemptEndBegun,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly recordRecovery: (
        write: RecoveryWrite,
      ) => Effect.Effect<RecoveryOutcome, DatabaseError | StoredRowError>;
      readonly openReplacementAttempt: (
        input: ReplacementInput,
      ) => Effect.Effect<
        AttemptAuthority,
        MutationError | DatabaseError | StoredRowError
      >;
      readonly observationsForIntent: (
        intentId: string,
      ) => Effect.Effect<
        readonly Observation[],
        DatabaseError | StoredRowError
      >;
      readonly dimensionLinksForIntent: (
        intentId: string,
      ) => Effect.Effect<
        readonly DimensionLink[],
        DatabaseError | StoredRowError
      >;
      readonly dimensionsForIntent: (
        intentId: string,
      ) => Effect.Effect<
        readonly StoredDimension[],
        DatabaseError | StoredRowError
      >;
      readonly dimensionSchedulesForIntent: (
        intentId: string,
      ) => Effect.Effect<
        readonly DimensionScheduleRow[],
        DatabaseError | StoredRowError
      >;
      /**
       * The same four reads over every intent of one goal, for the goal briefing.
       *
       * Not the `*ForIntent` reads in a loop: `dimensionSchedulesForGoal` is what makes a
       * dimension's state derivable across the goal rather than per intent, and
       * `observationsForGoal` returns one ascending sequence rather than N groups. See the
       * block comment above the statements.
       */
      readonly observationsForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly Observation[],
        DatabaseError | StoredRowError
      >;
      /** One page of the target's observations, dismissed included (A17, round obev). */
      readonly targetObservationsPage: (input: {
        readonly q?: string | undefined;
        readonly outcome?: ObservationOutcomeFilter | undefined;
        readonly goal?: string | undefined;
        readonly page: number;
        readonly pageSize: number;
      }) => Effect.Effect<
        TargetObservationsView,
        DatabaseError | StoredRowError
      >;
      /** One observation in full for the page's panel; `undefined` for an unknown id. */
      readonly targetObservationDetail: (
        observationId: string,
      ) => Effect.Effect<
        StoredObservationDetail | undefined,
        DatabaseError | StoredRowError
      >;
      /** One page of the target's event log, newest first (A18, round obev). */
      readonly eventsPage: (input: {
        readonly q?: string | undefined;
        readonly groups: readonly EventGroup[];
        readonly page: number;
        readonly pageSize: number;
      }) => Effect.Effect<StoredEventsPage, DatabaseError>;
      readonly dimensionLinksForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly DimensionLink[],
        DatabaseError | StoredRowError
      >;
      readonly dimensionsForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly StoredDimension[],
        DatabaseError | StoredRowError
      >;
      readonly dimensionText: (
        address: string,
      ) => Effect.Effect<string | undefined, DatabaseError | StoredRowError>;
      readonly dimensionSchedulesForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly DimensionScheduleRow[],
        DatabaseError | StoredRowError
      >;
      readonly currentSequence: Effect.Effect<number, DatabaseError>;
      /** The event log's own last-assigned sequence. Not {@link currentSequence}. */
      readonly currentEventSequence: Effect.Effect<number, DatabaseError>;
      readonly loadIntent: (
        intentId: string,
      ) => Effect.Effect<IntentRow | undefined, DatabaseError>;
      readonly loadAttempt: (
        attemptId: string,
        targetId: string,
      ) => Effect.Effect<
        AttemptRow | undefined,
        DatabaseError | StoredRowError
      >;
      readonly unsettledAttempts: () => Effect.Effect<
        readonly AttemptRow[],
        DatabaseError | StoredRowError
      >;
      /** How many of the target's workers are at work now (round needsyou). */
      readonly runningWorkers: () => Effect.Effect<number, DatabaseError>;
      /**
       * Every attempt some later attempt already replaces (S7): the set a restart
       * continuation must not open a second replacement for.
       */
      readonly replacedAttemptIds: () => Effect.Effect<
        ReadonlySet<string>,
        DatabaseError | StoredRowError
      >;
      readonly recoveriesForAttempt: (
        attemptId: string,
      ) => Effect.Effect<
        readonly AttemptRecoveryRow[],
        DatabaseError | StoredRowError
      >;
      readonly recentRecoveries: () => Effect.Effect<
        readonly (typeof RecentRecoveryRow.Type)[],
        DatabaseError | StoredRowError
      >;
      /** The harness session this **goal**'s rounds should be opened under. A hint. */
      readonly plannerLineage: (
        goalId: string,
      ) => Effect.Effect<string | undefined, DatabaseError | StoredRowError>;
      readonly recordPlannerLineage: (
        goalId: string,
        harnessSessionId: string,
      ) => Effect.Effect<void, DatabaseError>;
      /**
       * What kind of authority this caller holds, checked against stored state.
       *
       * The public face of the three authority paths. A caller of one kind cannot be read
       * as another: the answer is tagged like the question.
       */
      readonly callerAuthority: (
        caller: CallerContext,
      ) => Effect.Effect<
        CallerAuthority,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Opens a planner round and returns the authority a credential must carry. Refuses a
       * reused id, a second running round on the goal, and an ended goal. See the
       * implementation.
       */
      readonly openRound: (
        host: HostContext,
        input: OpenRoundInput,
      ) => Effect.Effect<
        RoundAuthority,
        MutationError | DatabaseError | StoredRowError
      >;
      /** One round by id, or `undefined`. Read-only. */
      readonly loadRound: (
        roundId: string,
      ) => Effect.Effect<
        StoredRound | undefined,
        DatabaseError | StoredRowError
      >;
      /**
       * Rounds a process left `running`, for the startup sweep. Narrower than
       * `unsettledAttempts`: see the implementation for why an `uncertain` round is final.
       */
      readonly roundsLeftRunning: () => Effect.Effect<
        readonly StoredRound[],
        DatabaseError | StoredRowError
      >;
      /** Points a round at the session the harness created, when it ignored ours. */
      readonly bindSessionToRound: (
        roundId: string,
        harnessSessionId: string,
      ) => Effect.Effect<string, DatabaseError>;
      /**
       * Records a round's terminal status. Guarded to `running`, like `settleAttempt`, and
       * appends `plan.round.settled` only when the status really moved.
       */
      readonly settleRound: (
        roundId: string,
        status: RoundTerminalStatus,
        settledBy: RoundSettler,
      ) => Effect.Effect<RoundSettlement, DatabaseError | StoredRowError>;
      /**
       * Supersedes a round's write authority and returns its new fence. `undefined` when
       * there is no such round.
       */
      readonly supersedeRound: (
        roundId: string,
      ) => Effect.Effect<number | undefined, DatabaseError>;
      /**
       * Records what a round concluded, under the round's own authority. Refuses a caller
       * of any other kind, and a round that already concluded.
       *
       * `objective_met` also ends the goal `met`, and `ruled_out` ends it
       * `completed_not_met` (round goaldef), `endedBy: "planner"`, in the same transaction
       * and only after the close's basis passed its checks ({@link GoalCloseRefused}).
       * `goalEnded` says whether this call was the one that did it — false when the goal
       * had already been ended, which is not an error. See the implementation.
       */
      readonly recordRoundDisposition: (
        caller: CallerContext,
        disposition: PlannedDisposition,
        /** Why, in the planner's own words. Stored as given; empty is accepted. */
        rationale: string,
        /** What a closing disposition rests on. Ignored by the three that end nothing. */
        close?: RoundCloseInput,
      ) => Effect.Effect<
        {
          readonly roundId: string;
          readonly disposition: PlannedDisposition;
          readonly rationale: string;
          readonly goalEnded: boolean;
          /** It takes effect once its agent was found not refused (round fallback1). */
          readonly held: boolean;
          readonly budget: number;
          readonly intentsAdded: number;
        },
        | MutationError
        | ChannelWriteRefused
        | GoalCloseRefused
        | DatabaseError
        | StoredRowError
      >;
      /**
       * Records that an agent that plans the goal pauses it, as the round's end (round
       * savepause1). The goal pauses when the round is over. See the implementation.
       */
      readonly recordRoundPause: (
        caller: CallerContext,
        input: {
          readonly reason: string;
          readonly constraintId: string | null;
        },
      ) => Effect.Effect<
        {
          readonly roundId: string;
          /** It takes effect once its agent was found not refused (round fallback1). */
          readonly held: boolean;
        },
        MutationError | GoalPauseRefused | DatabaseError | StoredRowError
      >;
      /** The pause a goal is in now, whoever made it (`goalPauses.ts`). */
      readonly openPause: GoalPauseOperations["openPause"];
      /** An agent of a round decides one waiting item, in YOLO mode (round yolo1). */
      readonly decideWaiting: (
        caller: CallerContext,
        input: DecideWaitingInput,
      ) => Effect.Effect<
        {
          readonly itemId: string;
          readonly decision: PlannerDecision;
          readonly replayed: boolean;
        },
        | YoloWriteRefused
        | RoundIntentRefused
        | ChannelWriteRefused
        | MutationError
        | DatabaseError
        | StoredRowError
      >;
      readonly yoloOf: YoloOperations["yoloOf"];
      readonly goalsInYolo: YoloOperations["goalsInYolo"];
      readonly turnOnYolo: YoloOperations["turnOnYolo"];
      readonly turnOffYolo: YoloOperations["turnOffYolo"];
      readonly waitingItems: YoloOperations["waitingItems"];
      /** What a round still has to decide of the list it was briefed with (round yolo1). */
      readonly roundWaitingItems: (
        roundId: string,
      ) => Effect.Effect<
        readonly WaitingItem[],
        DatabaseError | StoredRowError
      >;
      readonly yoloRoundDue: YoloOperations["yoloRoundDue"];
      readonly decisionsOf: YoloOperations["decisionsOf"];
      readonly markUnchecked: YoloOperations["markUnchecked"];
      readonly yoloRequest: YoloOperations["requestById"];
      readonly openYoloRequest: YoloOperations["openYoloRequest"];
      readonly settleYoloRequest: YoloOperations["settleYoloRequest"];
      readonly pendingYoloRequests: YoloOperations["pendingYoloRequests"];
      readonly openYoloRequestOf: YoloOperations["openRequestOf"];
      readonly untoldYoloRequests: YoloOperations["untoldYoloRequests"];
      readonly markYoloRequestTold: YoloOperations["markYoloRequestTold"];
      /**
       * What bit saw itself of an agent that planned a round, or that nobody could look at
       * it (round fallback1); an end that stands takes effect with it. See the
       * implementation.
       */
      readonly recordStageCheck: (
        roundId: string,
        stage: number,
        check: StageCheck,
      ) => Effect.Effect<
        { readonly recorded: boolean; readonly goalEnded: boolean },
        MutationError | DatabaseError | StoredRowError
      >;
      /** The main agent evaluator's one answer on the run its credential names. */
      readonly judgePlanningAgent: (
        caller: CallerContext,
        answer:
          | { readonly answer: "not_refused" }
          | {
              readonly answer: "refused";
              readonly words: string;
              readonly quote: string | null;
            },
      ) => Effect.Effect<
        { readonly goalEnded: boolean },
        MutationError | DatabaseError | StoredRowError
      >;
      /** {@link AttemptCheckOperations}, but for the write another transaction makes. */
      readonly judgeWorker: (
        caller: CallerContext,
        answer:
          | { readonly answer: "not_refused" }
          | {
              readonly answer: "refused";
              readonly words: string;
              readonly quote: string | null;
            },
      ) => Effect.Effect<void, MutationError | DatabaseError>;
      /** What a round's main agent recorded, oldest first, for its fallback's task. */
      readonly mainAgentRecords: (round: {
        readonly targetId: string;
        readonly roundId: string;
      }) => Effect.Effect<
        readonly MainAgentRecord[],
        DatabaseError | StoredRowError
      >;
      /** Puts an evaluator's failed stage back to waiting, for its one more try. */
      readonly reopenStage: ChainOperations["reopenStage"];
      /** Adds one answer a safety filter stopped to a stage, as bit sees it. */
      readonly recordSafetyStop: ChainOperations["recordSafetyStop"];
      /**
       * Records that the goal agent steered one of its goal's rounds, carrying no directive.
       *
       * Receipt-keyed, so a retried steer replays and appends one `plan.round.steered` event
       * rather than two. Refuses `invalid` for a round that is not this goal's and
       * `unauthorized` for a caller that is not a goal agent; it deliberately does **not**
       * refuse a round that has since settled — see the implementation on why a steer that
       * was delivered is recorded whatever the round did next.
       */
      readonly recordRoundSteer: (
        caller: CallerContext,
        input: {
          readonly operationId: string;
          readonly roundId: string;
          /**
           * Which way the directive reached the planner.
           *
           * `steered` appends `plan.round.steered`; `opened` appends nothing and writes only
           * the receipt, because a round that started with the directive in its prompt was
           * never redirected. Both are the operation's one delivery.
           */
          readonly how: "steered" | "opened" | "queued";
          readonly urgency: "queued" | "preemptive";
          readonly messageId: string;
        },
      ) => Effect.Effect<
        {
          readonly roundId: string;
          readonly goalId: string;
          readonly how: "steered" | "opened" | "queued";
          readonly urgency: "queued" | "preemptive";
          readonly messageId: string;
          readonly steeredAt: number;
        },
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * What one `steer_planner` operation already did, or `undefined` for a new one.
       *
       * Read **before** either of the tool's branches decides anything: one `operation_id` is
       * one delivery, whichever way it reached the planner, and a retry replays this rather
       * than delivering again. See the implementation on why it compares no request hash.
       */
      readonly steerReceipt: (
        caller: CallerContext,
        operationId: string,
      ) => Effect.Effect<
        | {
            readonly roundId: string;
            readonly goalId: string;
            readonly how: "steered" | "opened" | "queued";
            readonly urgency: "queued" | "preemptive";
            readonly messageId: string;
            readonly steeredAt: number;
          }
        | undefined,
        MutationError | DatabaseError | StoredRowError
      >;
      /**
       * Holds a steer for a round's main agent (fix 2): its `round_steers` row, the receipt
       * and `plan.round.steer.queued`, in one transaction. Claims no redirect: see
       * {@link markSteersDelivered}. Refuses `invalid` for a round not this goal's and
       * `conflict` for one that is no longer running.
       */
      readonly queueRoundSteer: (
        caller: CallerContext,
        input: {
          readonly operationId: string;
          readonly roundId: string;
          readonly urgency: "queued" | "preemptive";
          readonly messageId: string;
          readonly directive: string;
        },
      ) => Effect.Effect<
        {
          readonly roundId: string;
          readonly goalId: string;
          readonly how: "steered" | "opened" | "queued";
          readonly urgency: "queued" | "preemptive";
          readonly messageId: string;
          readonly steeredAt: number;
          readonly replayed: boolean;
        },
        MutationError | DatabaseError | StoredRowError
      >;
      /** A round's steers still queued, oldest first. */
      readonly queuedSteersOf: (
        roundId: string,
      ) => Effect.Effect<
        readonly StoredSteer[],
        DatabaseError | StoredRowError
      >;
      /** Every steer queued for one round, whatever became of it, oldest first. */
      readonly roundSteers: (
        roundId: string,
      ) => Effect.Effect<
        readonly StoredSteer[],
        DatabaseError | StoredRowError
      >;
      /** A goal's most recent queued steers (up to 50), newest first. */
      readonly goalSteers: (
        goalId: string,
      ) => Effect.Effect<
        readonly StoredSteer[],
        DatabaseError | StoredRowError
      >;
      /** One queued steer by its message id. */
      readonly steerByMessage: (
        messageId: string,
      ) => Effect.Effect<
        StoredSteer | undefined,
        DatabaseError | StoredRowError
      >;
      /**
       * Marks queued steers delivered, writing `plan.round.steered` for each. Rows no longer
       * queued are left alone; answers how many moved.
       */
      readonly markSteersDelivered: (
        roundId: string,
        messageIds: readonly string[],
        via: "opening" | "late",
      ) => Effect.Effect<number, DatabaseError | StoredRowError>;
      /**
       * Gives up on steers still queued — one round's, or (no round) every one in this
       * target, for the startup sweep — writing `plan.round.steer.not_delivered` for each.
       */
      readonly markSteersNotDelivered: (input: {
        readonly roundId: string | undefined;
        readonly reason: typeof SteerNotDeliveredReason.Type;
        readonly messageIds?: readonly string[] | undefined;
        readonly queuedBefore?: number | undefined;
      }) => Effect.Effect<
        readonly StoredSteer[],
        DatabaseError | StoredRowError
      >;
      /**
       * A goal's most recently active goal-agent session (slice 6a: one of several).
       *
       * A hint about the harness's storage, never a claim that a conversation is live: the
       * credential that made the session able to act died with the process that minted it.
       */
      readonly goalSession: (goalId: string) => Effect.Effect<
        | {
            readonly goalSessionId: string;
            readonly harnessSessionId: string;
            readonly harnessInstanceId: string | null;
            /** `null` on a row written before `0030`; never a guess. */
            readonly model: string | null;
            /** What the model is set to (`0003`); `null` for nothing chosen. */
            readonly modelOptions: readonly ModelOptionSelection[] | null;
            readonly openedAt: number;
            readonly endedAt: number | null;
          }
        | undefined,
        DatabaseError
      >;
      /**
       * Marks a turn in flight on a goal chat's or an importer chat's session (`0010`, goal
       * port P4 fix 1): written before the message goes to the harness, taken away when the
       * session goes idle, left by a server stop.
       */
      readonly openConversationTurn: (input: {
        readonly harnessSessionId: string;
        readonly targetId: string;
      }) => Effect.Effect<number, DatabaseError | StoredRowError>;
      /**
       * Takes one session's turn mark away — every mark, one written by a given instant, or
       * the one mark `openConversationTurn` answered. A session with none is not an error.
       */
      readonly settleConversationTurn: (
        harnessSessionId: string,
        options?:
          { readonly openedAtOrBefore: number } | { readonly openedAt: number },
      ) => Effect.Effect<void, DatabaseError>;
      /** Every session with a turn marked in flight on this target. */
      readonly openConversationTurns: () => Effect.Effect<
        ReadonlySet<string>,
        DatabaseError | StoredRowError
      >;
      /**
       * The goal-agent sessions a target has opened, most recently active first (S8; several
       * per goal since slice 6a). Records of opening, not of liveness.
       */
      readonly goalSessionsForTarget: (targetId: string) => Effect.Effect<
        readonly {
          readonly goalSessionId: string;
          readonly goalId: string;
          readonly goalName: string;
          readonly harnessSessionId: string;
          readonly harnessInstanceId: string | null;
          readonly model: string | null;
          readonly openedAt: number;
          readonly lastActiveAt: number;
          readonly endedAt: number | null;
          /** The goal's status, for the restart sweep. See {@link GoalSessionListRow}. */
          readonly goalStatus: string;
          /** This session's critical actions waiting on the operator. */
          readonly pendingCritical: number;
          /** Whether the goal needs the operator: {@link goalAttention}, for Needs you. */
          readonly attention: GoalAttention;
        }[],
        DatabaseError | StoredRowError
      >;
      /**
       * The harness sessions a target's worker attempts ran on, newest first and bounded by
       * `limit`, with the number of such sessions in all (S8). An attempt with no session yet
       * is not one.
       */
      readonly workerSessionsForTarget: (
        targetId: string,
        limit: number,
      ) => Effect.Effect<
        {
          readonly sessions: readonly {
            readonly attemptId: string;
            readonly question: string;
            /** The intent the attempt ran for, and its goal: the row's surface (bug-forge 7). */
            readonly intentId: string;
            readonly goalId: string;
            /** Whether that goal is still in this file; a row whose goal is gone opens the attempt. */
            readonly goalPresent: boolean;
            /** That goal's title, the row's crumb (bug-forge A fix 1, L2); null when it is gone. */
            readonly goalName: string | null;
            readonly workerId: string;
            readonly harnessSessionId: string;
            readonly harnessInstanceId: string | null;
            readonly model: string;
            readonly provenance: SessionProvenance;
            readonly status: string;
            readonly startedAt: number;
            readonly endedAt: number | null;
          }[];
          readonly total: number;
        },
        DatabaseError | StoredRowError
      >;
      /**
       * The planner sessions a target's goals have, newest first (A7 U8b): one per goal's
       * lineage, with its latest round, or `null` where none was recorded.
       */
      readonly plannerSessionsForTarget: (targetId: string) => Effect.Effect<
        readonly {
          readonly goalId: string;
          readonly goalName: string;
          readonly harnessSessionId: string;
          readonly createdAt: number;
          readonly round: {
            readonly roundId: string;
            readonly status: string;
            readonly harnessInstanceId: string | null;
            readonly model: string | null;
            readonly provenance: SessionProvenance | null;
            readonly startedAt: number;
            readonly endedAt: number | null;
            readonly disposition: string | null;
          } | null;
        }[],
        DatabaseError | StoredRowError
      >;
      /**
       * Every planner stage session of a target's rounds, newest first, at most `limit`
       * (slice 6c §7, goal port D1): main agent and challengers alike, each with its round.
       */
      readonly stageSessionsForTarget: (
        targetId: string,
        limit: number,
      ) => Effect.Effect<
        readonly StoredStageSession[],
        DatabaseError | StoredRowError
      >;
      /**
       * The harness sessions this target's scope imports have run on **and the harness confirmed
       * creating**, newest first, each with what it wrote.
       *
       * An index of the harness's storage and never a claim the harness still holds a session.
       * The figures are counted from the rows the writes left (`0024`), so they cannot go stale.
       */
      readonly importSessions: (targetId: string) => Effect.Effect<
        readonly {
          readonly harnessSessionId: string;
          readonly harnessInstanceId: string | null;
          /** The model of its latest run, which a switch may have changed (A6 F4). */
          readonly model: string;
          /** What that model is set to (`0028`), from the same run; `null` for nothing. */
          readonly modelOptions: readonly ModelOptionSelection[] | null;
          readonly openedAt: number;
          /** Every import run on this session, so a caller can ask which are still live. */
          readonly importIds: readonly string[];
          readonly entriesIn: number;
          readonly entriesOut: number;
          readonly assets: number;
          /** When the session was ended (`0026`), or `null` while any run of it is open. */
          readonly endedAt: number | null;
          /** Why its latest run ended (`0027`), or `null` while {@link endedAt} is. */
          readonly endedReason: ImportSessionEndReason | null;
          /** The newest run, which a message to the session is addressed to. */
          readonly latestImportId: string;
          /** The agent the session runs as (`0002`), from the run that opened it. */
          readonly agentId: string;
        }[],
        DatabaseError | StoredRowError
      >;
      /**
       * Records that an import's authority period has ended, and why (`0026`, `0027`). The
       * first close wins; idempotent after it.
       */
      readonly endImportSession: (
        importId: string,
        reason: ImportSessionEndReason,
      ) => Effect.Effect<void, DatabaseError>;
      /**
       * How an import's authority period ended, or `undefined` while it has not. `undefined`
       * too for an import with no row: the index is advisory, and its absence is not an
       * ending. `reason` is `null` for a row ended before `0027`.
       */
      readonly importSessionEnd: (importId: string) => Effect.Effect<
        | {
            readonly endedAt: number;
            readonly reason: ImportSessionEndReason | null;
          }
        | undefined,
        DatabaseError | StoredRowError
      >;
      /** One import run's row, or `undefined` for an id this file does not hold. */
      readonly importSession: (importId: string) => Effect.Effect<
        | {
            readonly targetId: string;
            readonly harnessSessionId: string;
            readonly harnessInstanceId: string | null;
            readonly model: string;
            /** What the session was opened with (`0028`); `null` for none, or not recorded. */
            readonly modelOptions: readonly ModelOptionSelection[] | null;
            /** The pages its entries may cite (`0029`); `null` on a row from before that. */
            readonly pages: readonly string[] | null;
            readonly endedAt: number | null;
            readonly endedReason: ImportSessionEndReason | null;
            /**
             * When the harness confirmed creating the session this row names (`0025`), or
             * `null` while it never did.
             *
             * **`null` is "nothing was ever said in this import", which is a different fact
             * from every other kind of silence.** The row is written before the session exists,
             * so an unconfirmed row names an id the harness may never have minted — and a
             * replay of it must answer "nobody has talked to this yet" rather than the
             * harness's "I no longer hold that session", which would tell an operator their
             * message had been lost.
             */
            readonly confirmedAt: number | null;
            /**
             * The agent this run's session runs as (`0002`): pinned when the session's first
             * message was sent, and what a reopen opens its successor as. `importer` on a row
             * written before the column existed.
             */
            readonly agentId: string;
            /**
             * The newest confirmed run of this row's harness session on its target — the one
             * {@link importSessions} lists as `latestImportId` and a message to the session is
             * addressed to. Equal to this run's own id when it is that run; another id when a
             * later run carried the session on (a reopen chain, A6 F4/F5); `null` when no run
             * of the session was ever confirmed.
             */
            readonly latestImportId: string | null;
            /** The system prompt its session was opened with (`0016`); null before. */
            readonly systemPrompt: string | null;
          }
        | undefined,
        DatabaseError | StoredRowError
      >;
      /**
       * Records that the harness created the session an import run's row names (`0025`). Until
       * it has, {@link importSessions} does not list the row.
       */
      readonly confirmImportSession: (
        importId: string,
      ) => Effect.Effect<void, DatabaseError>;
      /** Records that an import run is on a harness session. See `0024`. */
      readonly recordImportSession: (input: {
        readonly importId: string;
        readonly targetId: string;
        readonly harnessSessionId: string;
        readonly harnessInstanceId: string | null;
        readonly model: string;
        /** The resolved selections the session is opened with. See `0028`. */
        readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
        /** The pages its entries may cite, as the import starts. See `0029`. */
        readonly pages?: readonly string[] | undefined;
        /**
         * The agent the session runs as (`0002`). Required rather than defaulted: the opener
         * is the one place that knows which agent it opened, and a row is written once.
         */
        readonly agentId: string;
        /** The system prompt its session was opened with (`0016`, goal port slice F). */
        readonly systemPrompt?: string | undefined;
      }) => Effect.Effect<void, DatabaseError>;
      /** Rewrites the pages an import's entries may cite, once a message widened them (`0029`). */
      readonly recordImportPages: (
        importId: string,
        pages: readonly string[],
      ) => Effect.Effect<void, DatabaseError>;
      /**
       * Records an import session's switch to another model of its harness (A6 F4). `false`
       * when this file holds no such import.
       */
      readonly recordImportSessionModel: (input: {
        readonly importId: string;
        readonly model: string;
        readonly modelOptions: readonly ModelOptionSelection[] | undefined;
      }) => Effect.Effect<boolean, DatabaseError | StoredRowError>;
      /**
       * Every attempt made under one goal, oldest first, as one join.
       *
       * The rows as stored. What reads it is the goal agent's `list_attempts`, which is the
       * one thing on its tool surface that neither the briefing nor the intent list answers:
       * what has actually been *run*.
       */
      readonly attemptsForGoal: (
        goalId: string,
      ) => Effect.Effect<readonly AttemptRow[], DatabaseError | StoredRowError>;
      /** One intent's attempts, oldest first (goal-loop slice 5a). */
      readonly attemptsForIntent: (
        intentId: string,
      ) => Effect.Effect<readonly AttemptRow[], DatabaseError | StoredRowError>;
      /** Records that an attempt's worker read one intent with `read_intent` (F5). */
      readonly markIntentRead: (
        attemptId: string,
        intentId: string,
      ) => Effect.Effect<void, DatabaseError | StoredRowError>;
      /** The linked intents of an attempt's finding intent its session has not read (F5). */
      readonly unreadLinkedIntents: (
        attemptId: string,
      ) => Effect.Effect<readonly string[], DatabaseError | StoredRowError>;
      /** Exploration intent id → the finding intents of the goal that build on it (F5). */
      readonly findingLinksForGoal: (
        goalId: string,
      ) => Effect.Effect<
        ReadonlyMap<string, readonly string[]>,
        DatabaseError | StoredRowError
      >;
      /**
       * Every round of one goal, newest first, each with how many intents it added.
       *
       * The rows, not what this process is supervising: `running` here means the row was
       * never settled, which a dead process can leave behind.
       */
      readonly roundsForGoal: (
        goalId: string,
      ) => Effect.Effect<
        readonly (StoredRound & { readonly intentsAdded: number })[],
        DatabaseError | StoredRowError
      >;
      /**
       * The newest `limit` rounds of one goal with how many intents each created, in one
       * statement, and how many rounds the goal has (goal port G2, G1 review L4).
       */
      readonly roundPageForGoal: (
        goalId: string,
        limit: number,
      ) => Effect.Effect<
        {
          readonly rounds: readonly (StoredRound & {
            readonly intentsAdded: number;
          })[];
          readonly total: number;
        },
        DatabaseError | StoredRowError
      >;
      /** Every steer of a page of rounds, by round id, oldest first (goal port G2). */
      readonly roundSteersFor: (
        roundIds: readonly string[],
      ) => Effect.Effect<
        ReadonlyMap<string, readonly StoredSteer[]>,
        DatabaseError | StoredRowError
      >;
    }
>()("bit/persistence/ObservationStore") {
  /** Opens and migrates the database before exposing the store for this scope. */
  static readonly layer = (filename: string) =>
    Layer.effect(ObservationStore, makeStore()).pipe(
      Layer.provide(sqliteLayer(filename)),
    );

  /** Migrates an already-provided `SqlClient` before exposing the store over it. */
  static readonly layerWithClient = Layer.effect(ObservationStore, makeStore());
}
