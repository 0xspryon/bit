/**
 * Adding an intent, and the anchoring rule that governs it (DECISIONS.md §4 "intent
 * anchoring", §17 "one derivation, not a stored flag").
 *
 * §4 calls anchoring "the single most valuable idea here" and says to implement it before
 * anything else that writes to the graph. The rule: an intent anchors only to existing
 * recorded evidence — never to another intent, a goal or a hint — and an empty parent
 * list means a new top-level direction. That is what stops a long hunt drifting into
 * speculation about speculation.
 *
 * **Who may call this, and why that is not a worker.** Intents are planner-generated, and
 * a worker attempt cannot present planner authority: the store's attempt path validates
 * against a live unsettled attempt, which a planner does not have.
 *
 * A planner round has an authority of its own — `CallerContext` is a tagged union of
 * attempt, round and goal callers, and a round is a row with its own write fence
 * (`persistence/store.ts`, migration `0018`) — and `create_exploration_intent` **is** a round-scoped MCP
 * tool, with the budget and duplicate rules inside the write transaction (decision 10 of
 * `docs/design/goal-and-planner-flow.md`). That path is `addRoundIntent`, and its refusals
 * are its own: `budget_spent`, `duplicate`, `goal_ended`.
 *
 * **The contract below is the other path, and it is host-facing**: the operator creating an
 * intent from the browser, authorised by `HostContext` rather than by a credential. It has
 * no wire encoding and is not advertised as an MCP tool. Anchoring is enforced **in the
 * store** either way, which is the point of enforcing it there — one rule, two callers.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { AttemptEndView } from "./attemptEnd";
import {
  AttemptCheck,
  NO_ANSWER_REFUSED,
  RefusedWorker,
} from "./fallbackWorker";
import { InconclusiveReason } from "./inconclusiveReason";
import {
  IntentKind,
  IntentMarker,
  IntentResultView,
  MarkerKind,
  MarkerResultValue,
} from "./intentKind";

import { NeedsYouKind } from "./goal";
import { ModelPill } from "./goalSettings";
import { ModelOptionSelection } from "./modelOption";
import { ObservationAssetLink, ObservationOutcome } from "./observation";
import { IntentReportView, ReportReviewFailedView } from "./reports";
import { ObservationTriage, StoredCitedRequest, TriageView } from "./triage";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/**
 * Where an intent is in its life (goal-loop slice 5a).
 *
 * - `proposed` — promoted by a planner round and waiting for the operator's approval.
 * - `open` — available. Nothing is working it; "Run this intent" starts its chain.
 * - `claimed` — its worker chain is running. Exactly one attempt holds it at a time, named by
 *   {@link IntentView.claimedByAttemptId}; between two workers the finished attempt keeps the
 *   claim while its handoff summary is taken, so nothing else can start the intent.
 * - `completed_positive`, `completed_inconclusive`, `completed_negative` — **the intent's
 *   outcome, derived from its observations** ({@link deriveIntentOutcome}). A positive
 *   observation completes it as soon as the attempt that recorded it ends; otherwise it
 *   completes when its last worker ends. Each speaks to the intent's thesis under the
 *   conditions tested, never more: a negative is not "not vulnerable" (DECISIONS.md §4).
 * - `closed_by_planner` — a planner round's main agent closed the draft citing attempts that
 *   already answer it, or withdrew the open intent before it started. Not a test result.
 * - `rejected` — the operator decided it must not be tested, with a reason. Not a result.
 *
 * `answered` and `abandoned` (before slice 5a) were migrated: an answered intent's outcome
 * was derived from its observations and an abandoned one became rejected (migration 0009).
 */
export const IntentStatus = Schema.Literals([
  "proposed",
  "open",
  "claimed",
  "completed_positive",
  "completed_inconclusive",
  "completed_negative",
  "closed_by_planner",
  "rejected",
]);
export type IntentStatus = typeof IntentStatus.Type;

/** The three outcomes a completed intent can have. */
export type IntentOutcomeStatus = Extract<
  IntentStatus,
  "completed_positive" | "completed_inconclusive" | "completed_negative"
>;

/** Whether a status is a completed outcome. */
export const isIntentCompleted = (
  status: IntentStatus,
): status is IntentOutcomeStatus => status.startsWith("completed_");

/**
 * An intent's outcome from its observations' outcomes: at least one positive is
 * `completed_positive`; otherwise at least one inconclusive is `completed_inconclusive`;
 * otherwise `completed_negative`. **`null` when there is no observation at all**: a chain
 * that recorded nothing has no outcome to derive, and absence of evidence is never turned
 * into a negative.
 *
 * The caller has already left out what does not count: a refused worker's, and what a fallback
 * worker's own Negative settled (round workerfb1).
 */
export const deriveIntentOutcome = (
  outcomes: readonly ObservationOutcome[],
): IntentOutcomeStatus | null => {
  if (outcomes.length === 0) return null;
  if (outcomes.includes("positive")) return "completed_positive";
  if (outcomes.includes("inconclusive")) return "completed_inconclusive";
  return "completed_negative";
};

/** The statuses whose intent may be reopened: an outcome, a rejection, a planner closure. */
export const isIntentReopenable = (status: IntentStatus): boolean =>
  isIntentCompleted(status) ||
  status === "rejected" ||
  status === "closed_by_planner";

/**
 * One worker the main agent chose for an intent, in the order they run (goal-loop slice 4a).
 *
 * Run as a chain since slice 5a: worker 1 first, the next one only when the previous did not
 * come back positive, each continuing from the last one's handoff summary. `from` says where the choice came from:
 * a chain stage that drafted or changed the intent (its harness › model › thinking, on the
 * round's default worker definition), or the goal's default worker. What is stored of a default
 * worker is what the settings said when the intent was made; it runs on what they say when it
 * starts.
 */
export const IntentWorker = Schema.Struct({
  definitionId: Schema.String,
  pill: ModelPill,
  /**
   * `stage` and `default` are the main agent's choices (slice 4a); `operator` is a worker the
   * operator suggested with Suggest a worker… (slice 5a), appended to the end of the chain.
   * `fallback` is the goal's fallback worker (round workerfb1), after all of them: never
   * stored on an intent, but read from the settings, and on the attempt it ran as.
   */
  from: Schema.Literals(["stage", "default", "operator", "fallback"]),
  /** The chain stage the choice came from (1-based), or `null` for the default worker. */
  stage: Schema.NullOr(Schema.Int),
  /**
   * On a `default` worker: the planner named no definition either, so both its definition and
   * its pill are the goal's default worker's **as the settings stand when it starts**. Without
   * it the definition is the planner's choice, and only the pill follows the settings.
   */
  followsDefault: Schema.optionalKey(Schema.Literal(true)),
  /** The operator's optional reason for a suggested worker. */
  why: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** When the operator suggested it. */
  suggestedAt: Schema.optionalKey(EpochMillis),
});
export type IntentWorker = typeof IntentWorker.Type;

/**
 * Why the main agent closed a draft instead of promoting it, or withdrew an open intent
 * before it started (`closed_by_planner`).
 *
 * **Never a test result.** The attempts it cites tested the draft's thesis already; this is
 * the main agent's judgement that they answer it, credited to it, and the operator can
 * reopen the intent. A withdrawal may cite no attempt ({@link isWithdrawal}).
 */
export const IntentClosure = Schema.Struct({
  roundId: Schema.String,
  attemptIds: Schema.Array(Schema.String),
  /**
   * The conditions those attempts tested under, in the main agent's words. Empty for a
   * withdrawn intent, and never for a closed draft.
   */
  conditions: Schema.String,
  reason: Schema.String,
  closedAt: EpochMillis,
});
export type IntentClosure = typeof IntentClosure.Type;

/** Whether the closure withdrew an open intent, rather than closing a draft (`close_draft`). */
export const isWithdrawal = (closure: {
  readonly conditions: string;
}): boolean => closure.conditions === "";

/** How a promoted intent came out of its round (goal-loop slice 4a). */
export const IntentPromotion = Schema.Struct({
  roundId: Schema.String,
  /** The draft it was promoted from, or `null` when the main agent wrote it itself. */
  draftId: Schema.NullOr(Schema.String),
  /** The main agent's own note on what it did with the draft. */
  note: Schema.NullOr(Schema.String),
  /**
   * Why it needs the operator's approval, or `null` when it does not. Set from the goal's
   * "New intents need my approval" or by the main agent flagging it. For a side-quest
   * (`approvalBy: "side_quest"`, findings loop F8b) it is the main agent's why: why the
   * question is outside the goal's objective but worth testing.
   */
  approvalReason: Schema.NullOr(Schema.String),
  /**
   * Who held it for the operator: the goal's setting, the main agent's flag, or
   * `side_quest` — proposed with `propose_intent` as outside the goal's objective (F8b).
   * Kept after approval, so an approved side-quest still shows where it came from.
   */
  approvalBy: Schema.NullOr(
    Schema.Literals(["settings", "main_agent", "side_quest"]),
  ),
});
export type IntentPromotion = typeof IntentPromotion.Type;

/** Whether an intent was proposed as a side-quest (findings loop F8b), whatever it is now. */
export const isSideQuest = (intent: {
  readonly promotion: IntentPromotion | null;
}): boolean => intent.promotion?.approvalBy === "side_quest";

/**
 * Whether an intent is a **declined** proposal (findings loop F8b): rejected by the operator
 * while it was still proposed. "Declined" is the one closing word of a proposal, a side-quest
 * or an in-scope one (plan.md, 2026-11-30 round 3); a rejection of an open intent stays
 * "Rejected". A rejection written before F8b names no `from` and reads as Rejected.
 */
export const isDeclinedProposal = (intent: {
  readonly status: IntentStatus;
  readonly rejection: IntentRejection | null;
}): boolean =>
  intent.status === "rejected" && intent.rejection?.from === "proposed";

/**
 * An intent's status as an agent's one-line list words it (findings loop F8b): a side-quest
 * still proposed or declined says so; every other intent its status.
 */
export const intentStatusWords = (intent: {
  readonly status: IntentStatus;
  readonly promotion: IntentPromotion | null;
  readonly rejection: IntentRejection | null;
  readonly refusedWorkers?: readonly unknown[] | undefined;
}): string =>
  // Open, and no worker of it gave an answer, for a refusal (round workerfb1).
  (intent.refusedWorkers ?? []).length > 0
    ? `${intent.status} (${NO_ANSWER_REFUSED.toLowerCase()})`
    : !isSideQuest(intent)
      ? intent.status
      : intent.status === "proposed"
        ? "proposed side-quest"
        : isDeclinedProposal(intent)
          ? "declined side-quest"
          : intent.status;

/**
 * The hint an approved side-quest carries where the operator sees it (findings loop F8b): it
 * runs in the goal that proposed it, whose definition does not cover it.
 */
export const SIDE_QUEST_WIDEN_HINT =
  "Approved as a side-quest: it is outside this goal's objective as written. If it belongs to this goal, widen the goal's definition; otherwise it runs here as a one-off.";

/**
 * What creating one intent needs.
 *
 * `goalId` and `intentId` are host-owned, like the ones `seedAttempt` already takes. The
 * store checks them; it does not mint them, because the host is what knows whether this
 * is a new slice of an existing goal or a resumption of one it already has ids for.
 */
export const AddIntentInput = Schema.Struct({
  /** Stable operation identity. An exact retry replays; conflicting reuse is refused. */
  operationId: Schema.NonEmptyString,
  goalId: Schema.NonEmptyString,
  intentId: Schema.NonEmptyString,
  /** The actionable direction, as a question a bounded test could speak to. */
  question: Schema.NonEmptyString,
  /**
   * Observations this direction came out of.
   *
   * **Empty means a new top-level direction**, which is legitimate and is how a hunt
   * starts. A non-empty list must name stored observations under the same goal; an id
   * that names an intent or a goal is refused with a message saying so, because the
   * mistake it describes is a conceptual one and a bare failure teaches nothing.
   */
  anchorObservationIds: Schema.Array(Schema.String),
  /**
   * The untested dimension this intent exists to answer, as the **wire alias** a briefing
   * printed (`<observationId>#u<index>`).
   *
   * Null is the ordinary case and means only that the caller did not say. It never means
   * "this intent addresses nothing in particular".
   *
   * When it is given, three things follow. The dimension's briefing state becomes
   * `scheduled`, so a later round can tell "nobody has looked at this" from "work is out
   * for this". Duplicate-intent detection becomes a join rather than prose matching. And
   * an observation recorded under this intent may address that dimension even though
   * another intent of the same goal raised it — which is a path no worker could close
   * before (DECISIONS.md §17).
   */
  addressesDimension: Schema.NullOr(Schema.String),
  /**
   * Which configured harness instance this intent would like to run on.
   *
   * **Advisory, and never a pin.** It is a suggestion for whoever starts the run: the
   * resolution order is the operator's explicit pick, then this, then the server's
   * default. A suggestion that cannot be honoured (an instance that is not configured or
   * did not come up) is *replaced by the default and the run says so*, where an operator's
   * explicit pick would be refused. The attempt row stores what actually ran; this stores
   * only what was hoped for, and nothing reads it as provenance.
   *
   * Absent means no opinion. The empty string is not a way to say that and is refused.
   */
  suggestedInstanceId: Schema.optional(Schema.NonEmptyString),
  /** A model inside that instance, with the same standing: advisory, absent means none. */
  suggestedModel: Schema.optional(Schema.NonEmptyString),
  /**
   * What would be chosen *of* that model, in the shape `RunDraft.modelOptions` takes.
   *
   * **Absent is not empty.** Absent says the intent has no opinion and the model applies
   * its own defaults; an empty array would say the intent suggested "no options" and
   * claim an opinion that is not there. Only a suggestion somebody made is stored.
   */
  suggestedModelOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
  /**
   * What the intent is for (findings loop F5, `intentKind.ts`). Absent is an exploration
   * intent — every intent before kinds existed, and the only kind the operator's own path
   * makes. Fixed at creation.
   */
  kind: Schema.optional(IntentKind),
  /**
   * A finding intent's markers, in the planner's order: at least one `present`, one
   * `absent` and one `negative_control`, declared before any worker runs and never edited.
   */
  markers: Schema.optional(
    Schema.Array(Schema.Struct({ kind: MarkerKind, text: Schema.String })),
  ),
  /**
   * The exploration intents a finding intent builds on, in order: at least one, each of
   * the same goal and each with at least one observation (closure is not required).
   */
  linkedIntentIds: Schema.optional(Schema.Array(Schema.String)),
  /** What a fact-check intent checks: the statement, in the planner's words. */
  statement: Schema.optional(Schema.String),
  /**
   * The operator fact a fact-check intent tests (surface tree ST4), by its id: an approved
   * fact of the target. A check of it that ends disagreeing marks the fact contradicted.
   * Absent: the statement is not one of the operator's facts.
   */
  factId: Schema.optional(Schema.String),
  /**
   * The surface nodes the intent is about (surface tree ST2), each by its path as bit prints
   * it (`contracts/surface.ts`), in order. A host is a node. A path that names no node is
   * refused with the nearest that exist and nothing is written; an asset's raw path
   * (`GET 127.0.0.1:8080/api/orders/101`) resolves to the node the asset hangs on.
   *
   * **At least one, at every door an agent or the operator creates an intent through** —
   * the planner's three creation tools and the browser's form always pass the list, and an
   * empty one is refused with the target's hosts. One exception, which is not a choice: a
   * target whose tree has no node yet takes only the empty list, since there is nothing to
   * name; its first intents are about the target as a whole, and are given its first host
   * when a record makes it a node. A caller that passes no list at all (a fixture, a run
   * seeded by hand) names nothing and is not checked.
   */
  nodes: Schema.optional(Schema.Array(Schema.String)),
});
export type AddIntentInput = typeof AddIntentInput.Type;

/** What adding an intent returns. */
export const AddIntentResult = Schema.Struct({
  intentId: Schema.String,
  goalId: Schema.String,
  /** The observation ids this intent is anchored to, in the order given. */
  anchoredTo: Schema.Array(Schema.String),
  /** The dimension id the alias resolved to, or null when none was declared. */
  addressesDimensionId: Schema.NullOr(Schema.String),
  /** True when this intent is a new top-level direction rather than anchored work. */
  topLevel: Schema.Boolean,
  /** True when this call replayed an existing receipt rather than writing anew. */
  replayed: Schema.Boolean,
  /**
   * The nodes it names, by the path each resolved to (surface tree ST2), in order. Absent on
   * a receipt written before intents named nodes.
   */
  nodes: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AddIntentResult = typeof AddIntentResult.Type;

/**
 * The fewest words a rejection or closure reason may have (thin briefing 4, decision D5).
 *
 * A planner reads a rejected or planner-closed intent as closing **that exact question, for
 * the reason given** (`RECORD_READING_RULES`). "Not promising" or "covered" gives it nothing
 * to bound the closure by, so it either over-generalises or ignores the reason. Four words is
 * not a measure of quality — it is the least that can name what and why.
 */
export const REJECTION_REASON_MIN_WORDS = 4;

/** What the route, the dialog and `close_draft` say to a reason that is not specific. */
export const SPECIFIC_REASON_REFUSAL =
  "Say what exactly must not be tested and why, in at least four words. The planner reads this reason as closing this intent only, so a vague reason can shut off directions you still want.";

/** How many whitespace-separated words a reason has, once trimmed. */
export const reasonWordCount = (reason: string): number =>
  reason
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "").length;

/** Whether a reason names enough to be read as closing one question for one reason. */
export const isSpecificReason = (reason: string): boolean =>
  reasonWordCount(reason) >= REJECTION_REASON_MIN_WORDS;

/**
 * A rejection or closure reason: at least {@link REJECTION_REASON_MIN_WORDS} whitespace-
 * separated words once trimmed. Whitespace and line breaks are not words.
 */
export const SpecificReason = Schema.String.check(
  Schema.makeFilter<string>(
    (reason) =>
      isSpecificReason(reason) ? undefined : SPECIFIC_REASON_REFUSAL,
    {
      expected: `a reason of at least ${String(REJECTION_REASON_MIN_WORDS)} words`,
    },
  ),
);
export type SpecificReason = typeof SpecificReason.Type;

/**
 * What rejecting one intent needs (goal-loop slice 5a). Host-facing, like {@link AddIntentInput}.
 *
 * Rejected is the operator's call that an intent must not be tested — it could cause lasting
 * harm, or it targets something out of scope — and **it needs a reason**: the intent keeps its
 * history and is labelled rejected under its test conditions, so a later reader must be able
 * to tell why.
 */
export const RejectIntentInput = Schema.Struct({
  /** Stable operation identity. An exact retry replays; conflicting reuse is refused. */
  operationId: Schema.NonEmptyString,
  intentId: Schema.NonEmptyString,
  /** Why, in the operator's words: what exactly must not be tested, and why (thin briefing 4). */
  reason: SpecificReason,
});
export type RejectIntentInput = typeof RejectIntentInput.Type;

/** What rejecting an intent returns. */
export const RejectIntentResult = Schema.Struct({
  intentId: Schema.String,
  /** True when this call replayed an existing receipt rather than writing anew. */
  replayed: Schema.Boolean,
});
export type RejectIntentResult = typeof RejectIntentResult.Type;

/** Why an intent is rejected, and when. */
export const IntentRejection = Schema.Struct({
  reason: Schema.String,
  at: EpochMillis,
  /**
   * The status it was rejected from (findings loop F8b): `proposed` is a declined proposal.
   * Absent on a rejection written before F8b.
   */
  from: Schema.optionalKey(Schema.Literals(["proposed", "open"])),
  /**
   * The agent that decided it for the operator, while its goal was in YOLO mode (round
   * yolo1), and the round it did so in. Absent: the operator did.
   */
  by: Schema.optionalKey(
    Schema.Struct({
      agent: Schema.Literals(["main", "fallback"]),
      roundId: Schema.String,
    }),
  ),
});
export type IntentRejection = typeof IntentRejection.Type;

/** Who rejected an intent, in words for an agent. */
export const rejectedByWords = (
  rejection: Pick<IntentRejection, "by"> | null | undefined,
): string =>
  rejection?.by === undefined
    ? "the operator"
    : `the ${rejection.by.agent === "fallback" ? "fallback main agent" : "main agent"} of an earlier round, for the operator (YOLO mode)`;

/**
 * An intent's suggestion for how it would like to be run, as a browser reads it.
 *
 * Each field is null when the intent has no opinion on it. See
 * {@link AddIntentInput.suggestedInstanceId}: these are advisory, never provenance.
 */
export const IntentSuggestion = Schema.Struct({
  instanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  /** Null is no opinion; an empty array would be an opinion of "no options". */
  modelOptions: Schema.NullOr(Schema.Array(ModelOptionSelection)),
});
export type IntentSuggestion = typeof IntentSuggestion.Type;

/** How an attempt ran, as the Intents tab and the planner read it (goal-loop slice 5a). */
export const AttemptRunStatus = Schema.Literals([
  "running",
  "succeeded",
  "failed",
  "interrupted",
  "uncertain",
]);
export type AttemptRunStatus = typeof AttemptRunStatus.Type;

/**
 * What became of an attempt's handoff summary.
 *
 * - `pending` — asked for; the finishing worker is writing it.
 * - `stored` — the worker wrote it: {@link IntentAttemptHandoff.summary}.
 * - `missing` — it could not be had (the session is gone, the harness refused, a timeout):
 *   {@link IntentAttemptHandoff.reason} says which, and the next worker reads the attempt
 *   itself with `read_attempt`.
 * - `not_asked` — none is asked of this attempt: it failed, it was stopped, it recorded a
 *   positive, or it was the last worker. `reason` says which.
 */
export const HandoffState = Schema.Literals([
  "pending",
  "stored",
  "missing",
  "not_asked",
]);
export type HandoffState = typeof HandoffState.Type;

export const IntentAttemptHandoff = Schema.Struct({
  state: HandoffState,
  summary: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
});
export type IntentAttemptHandoff = typeof IntentAttemptHandoff.Type;

/** One steer the main agent delivered into an attempt (goal-loop slice 5a, decision 4). */
export const AttemptSteerView = Schema.Struct({
  messageId: Schema.String,
  roundId: Schema.String,
  /** The round's place in its goal, from 1; null when the round is not found. */
  roundNumber: Schema.NullOr(Schema.Int),
  message: Schema.String,
  deliveredAt: EpochMillis,
});
export type AttemptSteerView = typeof AttemptSteerView.Type;

/**
 * One message the goal agent delivered into an attempt with `message_worker` (goal-loop
 * slice 6a): "Message from the goal agent (session …)". Recorded only once the harness took
 * it. A critical one carries the operator's approval.
 */
export const AttemptGoalMessageView = Schema.Struct({
  messageId: Schema.String,
  goalSessionId: Schema.String,
  /** The goal-agent session's title when it has one, for "(session …)". */
  sessionTitle: Schema.NullOr(Schema.String),
  message: Schema.String,
  why: Schema.String,
  critical: Schema.Boolean,
  /** The critical action the operator approved for it, or null for one sent without asking. */
  approvedActionId: Schema.NullOr(Schema.String),
  approvedAt: Schema.NullOr(EpochMillis),
  deliveredAt: EpochMillis,
});
export type AttemptGoalMessageView = typeof AttemptGoalMessageView.Type;

/**
 * A critical action about one attempt that did not end as a delivered message (slice 6a):
 * a stop request with its outcome, or a critical message that was refused, denied, put away
 * or withdrawn. An approved message shows as its {@link AttemptGoalMessageView} instead.
 */
export const AttemptCriticalRequestView = Schema.Struct({
  actionId: Schema.String,
  kind: Schema.Literals(["message", "stop"]),
  goalSessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  /** The message asked for, or null for a stop request. */
  message: Schema.NullOr(Schema.String),
  why: Schema.String,
  state: Schema.Literals([
    "pending",
    "approved",
    "read_only",
    "denied",
    "dismissed",
    "withdrawn",
  ]),
  outcome: Schema.NullOr(Schema.String),
  requestedAt: EpochMillis,
  settledAt: Schema.NullOr(EpochMillis),
});
export type AttemptCriticalRequestView = typeof AttemptCriticalRequestView.Type;

/** One attempt against an intent, as its details show it. */
/**
 * A **parked** worker (findings loop F6c): its turn ended while its report was in flight,
 * so bit ended its session and kept its intent for it. It is waiting, not done: it takes
 * no place under "Run at most", and bit wakes its session with the verdict.
 */
export const IntentParkedView = Schema.Struct({
  attemptId: Schema.String,
  /** The report it waits on. */
  reportId: Schema.String,
  /**
   * Who has the report: the triager or the reviewer (`reviewer`), or — its review failed —
   * the operator, whose Accept or Return is what wakes the worker (`operator`).
   */
  with: Schema.Literals(["reviewer", "operator"]),
  /**
   * The verdict is in and the wake is due: it waits only for its goal to run again, or
   * for a place under "Run at most".
   */
  wakeDue: Schema.Boolean,
  /**
   * What holds a due wake back under a **running** goal (F6c fix 1, L2), so the page says
   * the actual reason:
   *
   * - `no_place`: every place under the goal's or the target's "Run at most" is taken;
   * - `could_not_start`: bit tried, and the wake could not start. `detail` is bit's
   *   sentence for it, and bit tries again by itself on a timer.
   *
   * Absent when nothing holds it — bit wakes the worker at its next check — and while the
   * wake is not due or the goal does not run (the goal's status says that).
   */
  wakeHeldBy: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.Literals(["no_place", "could_not_start"]),
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
  since: EpochMillis,
});
export type IntentParkedView = typeof IntentParkedView.Type;

export const IntentAttemptView = Schema.Struct({
  attemptId: Schema.String,
  /** Its place among the intent's attempts, from 1, oldest first. */
  number: Schema.Int,
  status: AttemptRunStatus,
  /** The worker of the chain it ran as (0-based), or null for an attempt outside a chain. */
  chainIndex: Schema.NullOr(Schema.Int),
  /** What actually ran: the harness instance, the model and the thinking level. */
  pill: ModelPill,
  /**
   * The worker definition it actually ran as (goal-loop slice 5b, fix 1, M1): its chain
   * worker's, or the one Resume in another worker… chose instead.
   */
  definitionId: Schema.String,
  harnessSessionId: Schema.NullOr(Schema.String),
  startedAt: EpochMillis,
  endedAt: Schema.NullOr(EpochMillis),
  /**
   * Its own result: its worker's verdict when it gave one, else from the observations it
   * recorded ({@link deriveIntentOutcome}'s rule, over this attempt's alone), or null when
   * it recorded none. Never a Positive that triage took away: see {@link positiveDismissed}.
   */
  result: Schema.NullOr(ObservationOutcome),
  /**
   * It claimed a positive that no longer stands (findings loop F4; F4 review 1, L4): its
   * worker ended it Positive, or it recorded a positive that was dismissed afterwards, and
   * no positive of it is left. `result` is then what is left (usually null) and its chip
   * says "Positive dismissed" — never a green Positive, which is what the chain does not
   * count either. The dismissal and its reason are among its {@link triage} records.
   * Absent otherwise.
   */
  positiveDismissed: Schema.optionalKey(Schema.Literal(true)),
  observationCount: Schema.Int,
  /** The conditions its observations were tested under, joined; empty when it recorded none. */
  conditions: Schema.String,
  handoff: Schema.NullOr(IntentAttemptHandoff),
  /**
   * Set when it was stopped: by the operator with Stop worker… (the reason is optional), or
   * by a planner round's main agent with `stop_attempt` (slice 6c, H4g: "Stopped by planner",
   * a two-word reason and the full message it sent the worker).
   */
  stop: Schema.NullOr(
    Schema.Struct({
      reason: Schema.NullOr(Schema.String),
      at: EpochMillis,
      /** Who stopped it. Absent on a view from before slice 6c: the operator. */
      by: Schema.optional(Schema.Literals(["operator", "planner"])),
      /** The planner's stop message to the worker, in full ("Stop message to the worker"). */
      message: Schema.optional(Schema.NullOr(Schema.String)),
      /** The round whose main agent stopped it, and its place in the goal. */
      roundId: Schema.optional(Schema.NullOr(Schema.String)),
      roundNumber: Schema.optional(Schema.NullOr(Schema.Int)),
      /**
       * A stop the goal agent asked for and the operator approved (slice 6a fix 4, L5):
       * `reason` is then null, and the agent's own reason is here, for the operator only.
       */
      atGoalAgentRequest: Schema.optional(Schema.Boolean),
      goalAgentReason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  /**
   * Its goal's wind-down (slice 6d, bug-forge B): when it was asked to wrap up and why — the
   * goal paused, ended or completed — with the full message it got (the intent page shows
   * it); when its window ran out and it was force-stopped; and the tool calls in flight then
   * or when the server stopped under it, one per line, whose effect is unknown. Absent or null
   * for an attempt no wind-down asked.
   *
   * `compactions` (findings loop PC) is the one wind-down that is not its goal's: the attempt
   * was asked to hand off after its goal's number of compactions, was still running at the
   * next one, and bit wound it down so the next worker starts fresh.
   */
  windDown: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        why: Schema.Literals(["paused", "ended", "completed", "compactions"]),
        at: EpochMillis,
        message: Schema.String,
        forceStoppedAt: Schema.NullOr(EpochMillis),
        uncertainCall: Schema.NullOr(Schema.String),
        /**
         * How its run ended once asked (bug-forge B fix 1): `answered` — it wrapped up in
         * time; `force_stopped` — its window ran out; `stopped` — stopped before it answered;
         * `server_stopped` — the server stopped while it wound down; `lost` — its session
         * ended. Null (or absent) while it still runs.
         */
        end: Schema.optional(
          Schema.NullOr(
            Schema.Literals([
              "answered",
              "force_stopped",
              "stopped",
              "server_stopped",
              "lost",
            ]),
          ),
        ),
        /** The harness would not take the request: its answer (bug-forge B fix 1, L1). */
        refused: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  /**
   * Its session's compactions (findings loop PC): how many times its harness compacted the
   * conversation while it ran, and the two goal settings it was started under — whether bit
   * re-sent its state after each one, and the count at which it was asked to hand off. Both
   * are null for an attempt started before the settings existed. Nothing is scored: with the
   * harness and model in {@link pill}, this is what an operator reads to compare attempts.
   * Absent on a view from before PC.
   */
  compaction: Schema.optionalKey(
    Schema.Struct({
      count: Schema.Int,
      resendState: Schema.NullOr(Schema.Boolean),
      handOffAfter: Schema.NullOr(Schema.Int),
      /**
       * Since when it has been asked to hand off: the compaction bit first asked at, said
       * once its session has taken a request (PC fix 1, n1; fix 2, R2-9). Null while it
       * has taken none.
       */
      handOffAskedAt: Schema.NullOr(EpochMillis),
    }),
  ),
  /**
   * Its worker's own end (bug-forge C3, `end_attempt`): the verdict, the reason and the
   * handoff summary. Absent or null for an attempt that did not call it.
   */
  end: Schema.optional(Schema.NullOr(AttemptEndView)),
  /**
   * What was found of its run (round workerfb1), once it ended without a positive: its model
   * refused, by whose word and in which words, or nobody could say. A refused attempt's
   * {@link result} is null: what it recorded stays readable and counts for nothing. Absent
   * while nobody looked, and for one that did not refuse.
   */
  check: Schema.optionalKey(AttemptCheck),
  /** Why it failed, for an attempt that failed for a technical reason. */
  failure: Schema.NullOr(Schema.String),
  /** The stopped or uncertain attempt this one resumed, with Resume in another worker…. */
  resumedFrom: Schema.NullOr(Schema.String),
  /**
   * The attempt whose harness session this one reopened (bug-forge C4): "Continues attempt N"
   * — the same conversation, so its worker remembers that attempt's work. Absent or null for
   * one that opened a session of its own.
   */
  continuesAttempt: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ attemptId: Schema.String, number: Schema.Int }),
    ),
  ),
  /**
   * The later attempt that reopened this one's session (bug-forge C4): "Resumed as attempt
   * N+1 in the same session". Absent or null until one did.
   */
  resumedAs: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ attemptId: Schema.String, number: Schema.Int }),
    ),
  ),
  /**
   * Why Resume could not reopen the paused attempt's session, so this attempt started fresh
   * from its handoff summary (bug-forge C4): the harness's own sentence. Absent or null when
   * it reopened, or never tried.
   */
  reopenRefused: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The goal loop started it by itself (goal-loop slice 6c, automatic dispatch): "Started
   * automatically". False for Run this intent, Resume and a chain's next worker.
   */
  startedAutomatically: Schema.optional(Schema.Boolean),
  /**
   * The folder its session ran in (goal port W1): `<target folder>/attempts/<attempt-id>`,
   * as a path on the server's machine (the operator's own). Null before W1, and for a
   * target without a folder, whose attempts ran in the server's workspace root. Absent on a
   * view from before W1.
   */
  folder: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * Why this attempt never ran, when its start failed after its row was written (fix 2,
   * M-1): it is `failed`, and its worker "could not start". `null` for one that ran.
   */
  startRefusal: Schema.NullOr(Schema.String),
  steers: Schema.Array(AttemptSteerView),
  /** Messages the goal agent delivered into it (slice 6a), oldest first. */
  goalMessages: Schema.Array(AttemptGoalMessageView),
  /** Stop requests and undelivered critical messages about it (slice 6a), oldest first. */
  criticalRequests: Schema.Array(AttemptCriticalRequestView),
  /**
   * Every positive this attempt recorded and what its triage made of it (findings loop F4),
   * in the order recorded: valid, pending, still being checked, or dismissed — a dismissed
   * one is listed here and nowhere else. Absent for an attempt that recorded no positive.
   */
  triage: Schema.optionalKey(Schema.Array(TriageView)),
  /** A triager is checking a positive of this attempt right now: its worker waits on it. */
  triageRunning: Schema.optionalKey(Schema.Literal(true)),
  /** It is parked now (findings loop F6c): see {@link IntentParkedView}. */
  parked: Schema.optionalKey(IntentParkedView),
  /**
   * When its turn ended to wait for a verdict and bit parked it (F6c); kept once it was
   * woken or stopped, so its transcript can say how it ended. Null for one never parked.
   */
  parkedAt: Schema.optional(Schema.NullOr(EpochMillis)),
  /**
   * The verdicts its first message carried (F6c): it is the parked session bit reopened
   * (`wake`), or a fresh worker told in its place (`fresh`).
   */
  verdictsTold: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        reportId: Schema.String,
        verdict: Schema.Literals(["accepted", "returned", "dismissed"]),
        by: Schema.Literals(["wake", "fresh"]),
      }),
    ),
  ),
});
export type IntentAttemptView = typeof IntentAttemptView.Type;

/** One line of an intent's history (H4): who did what, and when. */
export const IntentHistoryEntry = Schema.Struct({
  at: EpochMillis,
  /**
   * `you` — the operator; `planner` — a planner round; `loop` — the worker chain;
   * `goal_agent` — a goal-agent session (slice 6a: a message to a worker, a stop request).
   */
  who: Schema.Literals(["you", "planner", "loop", "goal_agent"]),
  /**
   * The line. Where it names a worker's pill, the pill is `{pill}` here and comes in
   * {@link pill}, so a browser says it in its instance's and model's words, as every pill
   * on its screens reads (goal port P6, Q2) — the raw ids are for agents.
   */
  text: Schema.String,
  /** The pill `{pill}` in {@link text} stands for. */
  pill: Schema.optionalKey(ModelPill),
});
export type IntentHistoryEntry = typeof IntentHistoryEntry.Type;

/** What a browser reads about one intent. */
/** What holds an Open intent the loop would start: a cap reached (goal port D1). */
export const IntentCapacityWait = Schema.Literals([
  "goal_at_capacity",
  "target_at_capacity",
]);
export type IntentCapacityWait = typeof IntentCapacityWait.Type;

/**
 * Why a goal's waiting intents start in the order they do (round intentorder): the main
 * agent's reason for the list it saved last, and the round it saved it in.
 */
export const IntentRunOrder = Schema.Struct({
  roundId: Schema.String,
  /** The round's number in its goal. */
  roundNumber: Schema.Int,
  reason: Schema.String,
});
export type IntentRunOrder = typeof IntentRunOrder.Type;

/** One declared marker with the result its newest reporting attempt gave it. */
export const IntentMarkerView = Schema.Struct({
  ...IntentMarker.fields,
  /** What that attempt saw; absent while no attempt has reported it: "Not checked yet". */
  result: Schema.optionalKey(MarkerResultValue),
  /** Its note: what was seen, naming the request. */
  note: Schema.optionalKey(Schema.String),
  /** Which attempt of the intent reported it, from 1. */
  attemptNumber: Schema.optionalKey(Schema.Int),
});
export type IntentMarkerView = typeof IntentMarkerView.Type;

/** One exploration intent a finding intent builds on, as its pane lists it. */
export const LinkedIntentView = Schema.Struct({
  intentId: Schema.String,
  question: Schema.String,
  status: IntentStatus,
  observations: Schema.Array(
    Schema.Struct({
      observationId: Schema.String,
      outcome: ObservationOutcome,
      /** The worker's one line, or its tested claim when it recorded none. */
      line: Schema.String,
    }),
  ),
});
export type LinkedIntentView = typeof LinkedIntentView.Type;

export const IntentView = Schema.Struct({
  intentId: Schema.String,
  goalId: Schema.String,
  question: Schema.String,
  status: IntentStatus,
  /** The observations this direction came out of, in order. Empty is a top-level direction. */
  anchoredTo: Schema.Array(Schema.String),
  /**
   * The untested dimension it addresses, as the wire alias a briefing prints
   * (`<observationId>#u<index>`), or null when none was declared.
   */
  addressesDimension: Schema.NullOr(Schema.String),
  /**
   * The surface nodes it is about (surface tree ST2), by path as the tree stands now, in
   * order. Empty only while its target's tree has no node: an intent made then is given the
   * target's first host when a record makes it a node (ST2 review 1, M1).
   */
  nodes: Schema.Array(Schema.String),
  createdAt: EpochMillis,
  /** The attempt holding the claim. Non-null exactly while `status` is `claimed`. */
  claimedByAttemptId: Schema.NullOr(Schema.String),
  /** What the intent would like to run on. Advisory; the attempt says what ran. */
  suggestion: IntentSuggestion,
  /** Attempts made against it so far, settled or not. A snapshot. */
  attempts: Schema.Int,
  /** How a planner round's main agent promoted it, or `null` for one made elsewhere. */
  promotion: Schema.NullOr(IntentPromotion),
  /** The workers chosen to run it, in order. Empty: the goal's default worker. */
  workers: Schema.Array(IntentWorker),
  /**
   * The worker skills chosen for it when it was created, by name and in order (findings loop
   * F3): what each of its workers is handed. Empty: none.
   */
  workerSkills: Schema.Array(Schema.String),
  /** Set while it is `closed_by_planner`: what the main agent cited. */
  closure: Schema.NullOr(IntentClosure),
  /** Set while it is `rejected`: the operator's reason. */
  rejection: Schema.NullOr(IntentRejection),
  /**
   * The chain its workers run in, in order (goal-loop slice 5a): the main agent's workers —
   * or the goal's default worker when it chose none — then any the operator suggested.
   */
  chain: Schema.Array(IntentWorker),
  /**
   * The chain's next worker (0-based) while the chain is running, or null when it is not.
   * Equal to `chain.length` between the last worker and the outcome.
   */
  chainNext: Schema.NullOr(Schema.Int),
  /**
   * What became of the fallback worker's turn in the intent's latest run (round workerfb1):
   * it ran or was skipped, and why. Absent until its turn came, or without one.
   */
  fallbackTurn: Schema.optionalKey(
    Schema.Struct({ runs: Schema.Boolean, why: Schema.String }),
  ),
  /**
   * An Open intent whose chain ended with no answer that counts because workers were refused
   * (round workerfb1): who, and in which words. Absent otherwise.
   */
  refusedWorkers: Schema.optionalKey(Schema.Array(RefusedWorker)),
  /** Every attempt against it, oldest first. */
  attemptList: Schema.Array(IntentAttemptView),
  history: Schema.Array(IntentHistoryEntry),
  /** When it reached its current outcome, for a completed intent. */
  completedAt: Schema.NullOr(EpochMillis),
  /**
   * Why a Completed · Inconclusive intent is inconclusive (findings loop F1): the reason its
   * worker gave when it ended its attempt Inconclusive — the newest such end of the intent's
   * latest run. Absent for any other status, and when no worker of that run ended its
   * attempt Inconclusive with a reason (the outcome then came from its observations, or
   * from an end made before reasons existed).
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  /**
   * When its status last changed (goal-loop slice 5b): added, approved, claimed by a run,
   * completed, rejected, closed by the planner, reopened, or open again after a chain
   * stopped. Overview's Recent intent changes orders by it.
   */
  statusChangedAt: EpochMillis,
  /**
   * Why an Open intent Plan automatically would start is not running yet (goal port D1, W1
   * review N2): its goal's "Run at most" or the target's "Run at most (whole target)" is
   * reached. Absent when neither holds it, when Plan automatically is off, or when it is not
   * one the loop would start. Only the goal's intent list carries it.
   */
  waiting: Schema.optionalKey(IntentCapacityWait),
  /**
   * An Open intent's place among those Plan automatically starts for this goal, in the order
   * it starts them (round intentorder): 1 is next. Absent for any other intent, while the
   * goal does not run, and with Plan automatically off. Only the goal's intent list carries
   * it.
   */
  runsNext: Schema.optionalKey(Schema.Int),
  /**
   * What of it waits on the operator, longest wait first (round intentgroups): the rows its
   * goal's {@link GoalAttention} is counted from, so the two never disagree. `subjectId` is
   * the triage's or the report's id, and the intent's own for the other kinds. Absent when
   * nothing of it does.
   */
  needsYou: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: NeedsYouKind,
        subjectId: Schema.String,
        since: EpochMillis,
      }),
    ),
  ),
  /**
   * An Open intent a pause held, whose held attempt ran on a pick the operator made by hand
   * (bug-forge E, C4 review 2 N3): the same chain worker resuming that attempt runs on the
   * same pick again, so Resume's dialog tells "reopens" from it, as the server does. Absent
   * otherwise.
   */
  pauseHeld: Schema.optionalKey(
    Schema.Struct({
      resumeFrom: Schema.String,
      workerIndex: Schema.Int,
      /** The pick's instance; null when the pick left the instance to the pill. */
      pickInstanceId: Schema.NullOr(Schema.String),
    }),
  ),
  /**
   * The positives of this intent nobody has checked yet (findings loop F4): triage pending,
   * or still with the triager. While there is one the intent cannot reach an outcome; a
   * pending one waits for the operator's Re-triage, Mark valid or Dismiss. Absent when none.
   */
  triagePending: Schema.optionalKey(Schema.Array(TriageView)),
  /**
   * Its positives left unchecked in YOLO mode (round yolo1): the triager could not check them,
   * they hold nothing back and support no finding, and the operator can still check each.
   * Absent when none.
   */
  triageUnchecked: Schema.optionalKey(Schema.Array(TriageView)),
  /**
   * This intent's reports whose review failed (findings loop F6b-1): three runs of a stage
   * gave no verdict, or the stage could not run. Each waits for the operator's Re-run,
   * Accept or Return. Absent when none.
   */
  reportsWaiting: Schema.optionalKey(Schema.Array(ReportReviewFailedView)),
  /**
   * Every report of this intent, oldest first (findings loop F6b-2, A9b K3–K3c): the row
   * says where the newest stands, and each attempt lists its own. Absent when none.
   */
  reports: Schema.optionalKey(Schema.Array(IntentReportView)),
  /**
   * Its worker is parked on a report (findings loop F6c): the intent stays `claimed` by
   * that attempt, nothing of it runs, and no other worker may start on it until the
   * verdict's wake, or the operator's Stop.
   */
  parked: Schema.optionalKey(IntentParkedView),
  /**
   * An Open intent whose chain reached its end while a positive of it was unchecked: held
   * open by triage, which neither the loop nor Resume moves — only that positive's triage
   * does. Absent otherwise.
   */
  heldByTriage: Schema.optionalKey(Schema.Literal(true)),
  /**
   * What the intent is for (findings loop F5, `intentKind.ts`). Absent is an exploration
   * intent — the quiet default, and every intent made before kinds existed.
   */
  kind: Schema.optionalKey(IntentKind),
  /** What a fact-check intent checks, in the planner's words. */
  statement: Schema.optionalKey(Schema.String),
  /**
   * A finding intent's markers, declared before any worker ran and never edited — each
   * with what the newest attempt that reported marker results saw of it, once one has.
   */
  markers: Schema.optionalKey(Schema.Array(IntentMarkerView)),
  /** The exploration intents a finding intent builds on, with the observations it used. */
  linkedIntents: Schema.optionalKey(Schema.Array(LinkedIntentView)),
  /** The finding intents that build on this one, oldest first; absent when none does. */
  usedBy: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Where a non-exploration intent stands, in its kind's words (`intentResultPhrase`):
   * confirmed, not confirmed with how many workers reached it, inconclusive with its
   * reason, open, triage pending or withdrawn. Absent for an exploration intent.
   */
  result: Schema.optionalKey(IntentResultView),
});
export type IntentView = typeof IntentView.Type;

/* ── Overview's At a glance (goal-loop slice 5b, A9 H1) ─────────────────────── */

/**
 * The statuses At a glance counts, in the order it shows them: every intent status that
 * exists today. "Waiting for quota" arrives with quotas (slice 7), and "finding" with
 * findings; neither is counted until it exists.
 */
export const GLANCE_STATUSES = [
  "proposed",
  "open",
  "claimed",
  "completed_positive",
  "completed_inconclusive",
  "completed_negative",
  "closed_by_planner",
  "rejected",
] as const satisfies readonly IntentStatus[];

/** One intent whose status changed recently, as Recent intent changes lists it. */
export const GlanceChange = Schema.Struct({
  intentId: Schema.String,
  question: Schema.String,
  status: IntentStatus,
  /**
   * Its worker is parked on a report (findings loop F6c): `claimed`, with nothing of it
   * running. The list says parked, in the Intents tab's words, never a running mark.
   */
  parked: Schema.optionalKey(IntentParkedView),
  changedAt: EpochMillis,
});
export type GlanceChange = typeof GlanceChange.Type;

/** Overview's At a glance and Recent intent changes for one goal (A9 H1). */
export const GoalGlanceView = Schema.Struct({
  goalId: Schema.String,
  /** How many of the goal's intents have each status; every status is present. */
  counts: Schema.Struct({
    proposed: Schema.Int,
    open: Schema.Int,
    claimed: Schema.Int,
    completed_positive: Schema.Int,
    completed_inconclusive: Schema.Int,
    completed_negative: Schema.Int,
    closed_by_planner: Schema.Int,
    rejected: Schema.Int,
  }),
  /** Every attempt against the goal's intents, as the Intents tab's Attempts column adds up. */
  attempts: Schema.Int,
  /** Every observation recorded under them. */
  observations: Schema.Int,
  /** The intents whose status changed last, newest first. */
  recent: Schema.Array(GlanceChange),
});
export type GoalGlanceView = typeof GoalGlanceView.Type;

/** How many changes Recent intent changes lists. */
export const GLANCE_RECENT = 5;

/**
 * **The one derivation** of At a glance (goal-loop slice 5b): from the goal's intents exactly
 * as the Intents tab reads them. The server answers Overview's read with it over the views
 * its Intents route answers, and the browser applies it to the Intents tab's own list as that
 * list moves live — so the two can never disagree.
 */
export const goalGlance = (
  goalId: string,
  intents: readonly IntentView[],
  limit: number = GLANCE_RECENT,
): GoalGlanceView => {
  const counts = {
    proposed: 0,
    open: 0,
    claimed: 0,
    completed_positive: 0,
    completed_inconclusive: 0,
    completed_negative: 0,
    closed_by_planner: 0,
    rejected: 0,
  };
  let attempts = 0;
  let observations = 0;
  for (const intent of intents) {
    counts[intent.status] += 1;
    attempts += intent.attempts;
    for (const attempt of intent.attemptList)
      observations += attempt.observationCount;
  }
  const recent = [...intents]
    .sort(
      (a, b) =>
        b.statusChangedAt - a.statusChangedAt ||
        b.intentId.localeCompare(a.intentId),
    )
    .slice(0, limit)
    .map((intent) => ({
      intentId: intent.intentId,
      question: intent.question,
      status: intent.status,
      ...(intent.parked === undefined ? {} : { parked: intent.parked }),
      changedAt: intent.statusChangedAt,
    }));
  return { goalId, counts, attempts, observations, recent };
};

/**
 * What the add-intent form submits.
 *
 * As with {@link GoalDraft}, **the server mints the intent id and the operation id**; the
 * goal is in the path. The question is trimmed and must not be blank. Anchors and the
 * dimension are checked by the store's anchoring rule, whose refusals are written to teach
 * and are shown as written.
 *
 * The suggestion fields are {@link AddIntentInput}'s, with the same meaning: advisory,
 * and absent is not empty.
 */
export const IntentDraft = Schema.Struct({
  question: Schema.Trim.check(Schema.isNonEmpty()),
  /** Empty means a new top-level direction. */
  anchorObservationIds: Schema.Array(Schema.String),
  /** Null when the caller did not say which dimension this addresses. */
  addressesDimension: Schema.NullOr(Schema.String),
  /**
   * The surface nodes it is about (surface tree ST2), by path: at least one, unless the
   * target's tree has no node yet (then none). An empty list where there are nodes, and a
   * path that names no node, are refused as `IntentRefused` `invalid` — the first naming
   * the target's hosts, the second the nearest paths that exist.
   */
  nodes: Schema.Array(Schema.String),
  suggestedInstanceId: Schema.optional(Schema.NonEmptyString),
  suggestedModel: Schema.optional(Schema.NonEmptyString),
  suggestedModelOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
});
export type IntentDraft = typeof IntentDraft.Type;

/** What Reject… submits. The rejecter is the operator by construction; the reason is required. */
export const IntentRejectDraft = Schema.Struct({
  reason: Schema.Trim.check(Schema.isNonEmpty()),
});
export type IntentRejectDraft = typeof IntentRejectDraft.Type;

/** What Suggest a worker… submits (H4f): a worker for the end of the intent's chain. */
export const SuggestWorkerDraft = Schema.Struct({
  definitionId: Schema.NonEmptyString,
  pill: ModelPill,
  /** Optional: why this worker. Empty or absent means none given. */
  why: Schema.optional(Schema.String),
});
export type SuggestWorkerDraft = typeof SuggestWorkerDraft.Type;

/** What Stop worker… submits (H4g): the reason is optional. */
export const StopWorkerDraft = Schema.Struct({
  reason: Schema.optional(Schema.String),
});
export type StopWorkerDraft = typeof StopWorkerDraft.Type;

/**
 * What Resume in another worker… submits (H4g): the stopped or uncertain attempt to resume
 * from, and which of the intent's chain workers runs next (0-based). The new attempt gets the
 * "Next-worker handoff" brief and read-only access to the earlier attempts.
 */
export const ResumeIntentDraft = Schema.Struct({
  fromAttemptId: Schema.NonEmptyString,
  workerIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * The worker definition it runs as (goal-loop slice 5b), when not that chain worker's own:
   * an active worker definition of the target. Absent: the chain worker's.
   */
  definitionId: Schema.optional(Schema.NonEmptyString),
});
export type ResumeIntentDraft = typeof ResumeIntentDraft.Type;

/**
 * One untested dimension an observation recorded, as a picker offers it.
 *
 * `address` is the wire alias a briefing prints (`<observationId>#u<index>`), derived from
 * the observation row and never stored a second time, and it is what
 * {@link IntentDraft.addressesDimension} takes. `text` is the sentence the worker wrote.
 */
export const ObservationDimensionView = Schema.Struct({
  address: Schema.String,
  text: Schema.String,
  /**
   * The node it is about (fun, R1-L7): a member's path (`shop.test:8080 cookie: session`)
   * or any node's. Absent for a plain sentence.
   */
  about: Schema.optionalKey(Schema.String),
});
export type ObservationDimensionView = typeof ObservationDimensionView.Type;

/**
 * An observation under a goal, as much of it as choosing an anchor needs.
 *
 * **A digest, not the record.** The add-intent form has to let an operator pick evidence to
 * anchor to and a dimension to address, and both are choices among sentences: the claim
 * that was tested, how it came out, and what it left untested. The case-by-case evidence is
 * not needed to choose and is not here; this is deliberately not a way to read the
 * observation. Its format (`caseBased` or `summary`) does not matter to this choice and so
 * is not carried either.
 */
export const GoalObservationView = Schema.Struct({
  observationId: Schema.String,
  /** The intent it was recorded under, which may be a sibling of the one being added. */
  intentId: Schema.String,
  testedClaim: Schema.String,
  /** The worker's one-line result (thin briefing fix 1, L3), or null for an older one. */
  resultLine: Schema.NullOr(Schema.String),
  outcome: ObservationOutcome,
  /**
   * Why its outcome is inconclusive (findings loop F1). Absent for any other outcome, and
   * for an inconclusive observation recorded before the reason existed.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  untestedDimensions: Schema.Array(ObservationDimensionView),
  /** The attempt that recorded it (goal port G1): what its row on an intent names. */
  attemptId: Schema.String,
  /** The assets it linked (goal port G1), tested first; empty for none. */
  assets: Schema.Array(ObservationAssetLink),
  /** The stored proxy requests it cites (findings loop F4); absent when it cites none. */
  requests: Schema.optionalKey(Schema.Array(StoredCitedRequest)),
  /** Where a positive's triage stands (F4): valid, or pending with why. Absent when untriaged. */
  triage: Schema.optionalKey(ObservationTriage),
  /** Its worker was refused (round workerfb1): it counts for nothing. */
  workerRefused: Schema.optionalKey(Schema.Literal(true)),
});
export type GoalObservationView = typeof GoalObservationView.Type;
