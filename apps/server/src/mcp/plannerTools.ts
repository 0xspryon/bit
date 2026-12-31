/**
 * The planner round's toolkit: what one bounded unit of planning may do.
 *
 * Sibling of `mcp/tools.ts`, which is the worker attempt's. The two are separate
 * `Toolkit`s bound to separate endpoints by `mcp/server.ts`, which is the whole of this
 * slice's first ruling: until now there was one global toolkit, so a round's session
 * listed `record_observation` and every call it made was refused by the store. The
 * authority boundary held and the tool surface disagreed with it.
 *
 * ## The tools
 *
 * | Tool | Writes |
 * | --- | --- |
 * | `create_exploration_intent` | yes — wraps `store.addRoundIntent` |
 * | `close_draft` | yes — closes a draft attempts already answer (slice 4a) |
 * | `set_intent_order` | yes — the order the goal's waiting intents start in, whole (round intentorder) |
 * | `withdraw_intent` | yes — closes a waiting intent a result answered or made pointless (round intentorder) |
 * | `record_round_disposition` | yes — and ends the goal on `objective_met`; refused while a note the round took is unresolved (slice 4b), unless its butler did not finish (ST3b-1 fix 1) |
 * | `resolve_planner_note` | yes — adopts or declines one of the round's notes (slice 4b) |
 * | `ask_operator` | yes — at most two questions per round; they hold nothing back (slice 4b) |
 * | `read_drafts` | no |
 * | `list_intents` | no |
 * | `list_observations` | no |
 * | `read_observation` | no — one observation of the goal in full (goal port G2) |
 * | `list_open_questions` | no |
 * | `list_harnesses` | no |
 *
 * **Every one of them is scoped by the credential and not by an argument.** There is no
 * `goal_id` parameter anywhere in this file. The goal comes from {@link McpInvocation},
 * which the transport's auth middleware builds from the presented bearer, so a planner
 * that named another goal would be describing a resource it has no way to address — the
 * same property `record_observation`'s provenance has, for the same reason.
 *
 * ## What the reads are for, and why they exist beside the briefing
 *
 * A round is prompted with the goal briefing: every intent and every observation named,
 * each observation on one line and no body printed (thin briefing 2) — `read_observation`
 * is the one read that gives an observation's full record on demand. Otherwise the
 * reads are not how the planner learns what happened — they are how it
 * reads the graph **live**, including its own writes within the round (the spec's decision
 * 9). The round row's `started_at_sequence` is provenance and never a snapshot, and a
 * worker settling an attempt mid-round moves the graph under the planner's feet. That is
 * also why the duplicate and budget rules are enforced at write time inside `create_exploration_intent`
 * rather than left to the planner's last read: a live read protects the planner only
 * against itself (decision 10).
 *
 * `list_observations` returns a **digest** and deliberately not the record: tested claim,
 * outcome, interpretation and the untested dimensions with their addresses. A full record
 * is in the briefing or one `read_observation` away, and shipping a second complete copy
 * of every one through a tool would double the cost of the same bytes. The one
 * thing the digest carries that a planner cannot get from prose is the dimension
 * **address**, because that is what `create_exploration_intent` takes.
 *
 * ## Refusals are results, not transport errors
 *
 * Every tool uses `failureMode: "return"`, so a refusal is a tool *result* the model
 * reads rather than a torn-down turn. That matters most for the budget: "your budget is
 * spent, record your disposition" is an instruction, and a planner whose turn died on it
 * would have nothing to act on.
 */
import { SessionTasks } from "../agent/sessionTasks";
import { ReadConstraints, readConstraintsHandler } from "./constraintTools";
import { ReadFacts, readFactsHandler } from "./factTools";
import { ReadTask, gateHandlers, readTaskHandler } from "./taskTool";
import {
  ModelOptionSelection,
  ObservationOutcome,
  FollowUpStatus,
  IntentStatus,
  PLANNER_QUESTIONS_PER_ROUND,
  PlannedDisposition,
  dimensionsOf,
  type Observation,
  type OpenQuestion,
  SPECIFIC_REASON_REFUSAL,
  isSpecificReason,
  isNullWord,
  optionalNone,
  optionalNoneId,
  PlannerDecision,
  WORKER_REFUSED_MARK,
} from "@bit/contracts";
import {
  InconclusiveReason,
  IntentKind,
  isDeclinedProposal,
  isSideQuest,
  listedModelOf,
  modelOptionDescriptors,
  type ModelOptionDescriptor,
} from "@bit/contracts";
import { ReadIntent, goalReadIntent } from "./intentRead";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { Tool } from "effect/ai";
import { roleHandlers, roleToolkit } from "./roleToolkit";

import { McpInvocation } from "./invocation";
import {
  ListFindings,
  ReadFinding,
  listFindingsHandler,
  readFindingHandler,
} from "./findingTools";
import {
  AttemptReadRefused,
  READ_ATTEMPT_DESCRIPTION,
  ReadAttemptArgs,
  ReadAttemptOutcome,
  attemptReads,
  evidenceLines,
} from "./attemptReads";
import { makeRoundReads, type RoundReads } from "./roundReads";
import {
  PlannerReadAncestorObservations,
  NODE_READ_MAX,
  PlannerReadNodeObservations,
  READ_NODE_BEFORE_INTENT_RULE,
  ReadSurface,
  optionalCount,
  surfaceReads,
} from "./surfaceReads";
import {
  LIST_PAGE_DEFAULT,
  LIST_PAGE_MAX,
  listPagingLines,
  pageAfter,
  pageArgs,
  unknownCursorRefusal,
} from "./paging";
import {
  PAUSE_CONSTRAINT_PARAMETER,
  PAUSE_GOAL_DESCRIPTION,
  PAUSE_HELD_NOTE,
  PAUSE_REASON_PARAMETER,
  PAUSE_RECORDED_NOTE,
  refusedWorkerWords,
} from "@bit/prompts";
import { LoopSignals, announce } from "../run/steering";
import { HarnessResolver } from "../harness/resolver";
import { openQuestionsOf, raisedDimensionLines } from "../briefing/briefing";
import {
  readableIndex,
  readableObservations,
  readerFields,
  unreadableObservationDetail,
} from "../briefing/readable";
import {
  CLOSURE_REASON_LINE_MAX,
  ORDER_REASON_MAX,
  observationRecord,
} from "../briefing/goalBriefing";
import { observationConnectionLines } from "../briefing/contexts";
import { askListings, isReady, type HarnessListing } from "../harness/resolver";
import type { ChannelRoundWriter } from "../persistence/plannerChannelsStore";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import type { ObservationStore } from "../persistence/store";
import { agentDefinitionsFor, workerChoiceProblem } from "../agent/promptTexts";
import { BIT_WORKER_SKILLS } from "../skills/catalogue";

/* ── The refusal ─────────────────────────────────────────────────────────────── */

/**
 * A planner tool call this server declined, in terms the planner can act on.
 *
 * One refusal shape across all six tools rather than one per tool, because the corrections
 * do not partition by tool: `stale` can end any of them and `unauthorized` can end any of
 * them, and a planner reading six shapes would have six places to learn the same two
 * facts.
 *
 * - `budget_spent` — this round has added as many intents as it may. **Stop adding and
 *   record a disposition**; the budget is a property of the round, so a new
 *   `operation_id` will not raise it. Recording a disposition still works.
 * - `duplicate` — another live intent of this goal already addresses the dimension this
 *   one named. {@link duplicate_of} is that intent.
 * - `goal_ended` — the goal is `met` or `abandoned`, so nothing new is dispatched under
 *   it. A disposition can still be recorded; an intent cannot be added.
 * - `anchoring` — the anchoring rule refused this intent: an anchor that is not recorded
 *   evidence, an anchor from another goal, a dimension address that does not resolve. The
 *   detail is the store's own sentence and is written to be acted on.
 * - `conflict` — an `operation_id` already used with different arguments, or a round that
 *   has already recorded a disposition. Nothing was written either way.
 * - `unauthorized` — this credential is not a planner round's, or names another goal.
 * - `stale` — this round is no longer the live one: it settled, or a sweep superseded it
 *   while the planner was working. **Nothing sent under it will be recorded, and intents
 *   already added are unaffected and still stored.** Stop and report; do not retry.
 * - `unavailable` — the target's database could not be reached. Nothing was recorded, and
 *   this is the one reason that says nothing about what the planner asked for.
 *
 * **Seven reasons and no eighth, in particular no bare `invalid`.** The store's
 * `MutationError` has an `invalid` reason and {@link asRefusal} maps it to `anchoring`
 * rather than passing the word through, because on these tools it is only ever the
 * anchoring family: the goal comes from the credential, the intent id is derived here, and
 * the anchor and dimension checks are the only other things that can produce it. A
 * declared reason nothing can produce would be a branch a planner's prompt might be
 * written against and a test could never reach.
 */
export class PlannerToolRefused extends Schema.TaggedError<PlannerToolRefused>()(
  "PlannerToolRefused",
  {
    reason: Schema.Literals([
      "budget_spent",
      "duplicate",
      "goal_ended",
      "anchoring",
      "conflict",
      "unauthorized",
      "stale",
      "unavailable",
      "invalid",
      "unknown_draft",
      "draft_used",
      // Its session has not read its task's current revision (goal port slice F).
      "task_unread",
      "own_draft",
      "worker_stage",
      /** `worker_definition` names no active worker definition of this target (slice 5b). */
      "worker_definition",
      /** `worker_skills` names a skill this target does not offer its workers (findings F3). */
      "worker_skills",
      "citation",
      /** An id that is no intent of this goal (round intentorder). */
      "unknown_intent",
      /** `withdraw_intent` on an intent that does not wait to start (round intentorder). */
      "not_waiting",
      /** `withdraw_intent` on one the operator added, approved or reopened. */
      "operators_intent",
      /** A finding intent's markers are not what they must be (findings loop F5). */
      "markers",
      /** A finding intent links an intent it may not build on (findings loop F5). */
      "linked_intents",
      /** A fact-check intent has no statement to check (findings loop F5). */
      "statement",
      /** A fact-check intent names a fact that is not an approved fact (surface tree ST4). */
      "fact",
      "question_limit",
      "duplicate_question",
      "unknown_note",
      "note_not_in_round",
      "note_resolved",
      "notes_unresolved",
      /** The main agent resolving a note in a round whose butler did not finish. */
      "butler_unfinished",
      /**
       * `create_exploration_intent` anchored to, or `close_draft` cited, a record this session has not
       * read this round (thin briefing fix 1, M2): the detail names the ids to read. And a
       * creation tool named a node this session has not read this round (surface tree
       * ST2): the detail names the paths and the read to make.
       */
      "unread",
      /** A creation tool's `nodes` names a path that is no node, or names none (ST2). */
      "unknown_node",
      /** `update_finding` named no finding of this target (findings loop F6a). */
      "unknown_finding",
      /** `update_finding`'s base_revision is not the finding's current one (F6a). */
      "base_revision",
      /** `update_finding` on a finding the operator withdrew (F6a). */
      "withdrawn",
      /** `update_finding` named an observation or request this target does not hold (F6a). */
      "unknown_ids",
      /** A met close on a goal that ends on a finding and has no accepted one (goaldef). */
      "no_accepted_finding",
      /** A close that does not state its basis, or names what it may not (goaldef). */
      "close_basis",
      /** A ruled-out close while an intent of the goal is open or claimed (goaldef). */
      "open_work",
      /** A ruled-out close while a positive of the goal is not settled (goaldef). */
      "unsettled_positive",
      /** `pause_goal` named no approved constraint of this target (round savepause1). */
      "unknown_constraint",
      /** `ask_operator` in YOLO mode, and a round's end over an undecided item (yolo1). */
      "nobody_answers",
      "items_undecided",
      /** `decide_waiting`'s own (round yolo1): its detail says what to do instead. */
      "not_in_yolo",
      "wrong_decision",
      "reason_missing",
      "answer",
      "already_decided",
      "already_started",
    ]),
    detail: Schema.String,
    /**
     * The intent a `duplicate` refusal collided with. Null for every other reason.
     *
     * Spelled snake_case because this struct *is* the wire shape — a tool failure is
     * encoded through its own schema and there is no `encodeKeys` pass on it — and a
     * planner reading `duplicateOf` beside `operation_id` would be reading two
     * conventions in one payload.
     */
    duplicate_of: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** A refusal with no duplicate to name, which is all of them but one. */
/** The chain store's reasons that a planner tool answers with as they are (fix 1, L5). */
export const CHAIN_REASONS = [
  "invalid",
  "conflict",
  "unauthorized",
  "stale",
  "unknown_draft",
  "draft_used",
  "own_draft",
  "worker_stage",
  "citation",
  "worker_skills",
  "unknown_intent",
  "not_waiting",
  "operators_intent",
] as const;

/** The findings store's reasons, answered as they are (findings loop F6a). */
export const FINDING_REASONS = [
  "invalid",
  "conflict",
  "unauthorized",
  "stale",
  "unknown_finding",
  "base_revision",
  "withdrawn",
  "unknown_ids",
] as const;

/**
 * The planner channels' reasons (goal-loop slice 4b), answered as they are: each detail is
 * written to be acted on — which note, which question, what to do instead.
 */
export const CHANNEL_REASONS = [
  "invalid",
  "conflict",
  "unauthorized",
  "stale",
  "question_limit",
  "duplicate_question",
  "unknown_note",
  "note_not_in_round",
  "note_resolved",
  "notes_unresolved",
  "butler_unfinished",
  "nobody_answers",
  "items_undecided",
] as const;

/** What `decide_waiting` is refused with (round yolo1), answered as it is. */
const YOLO_REASONS = [
  "not_in_yolo",
  "not_waiting",
  "wrong_decision",
  "reason_missing",
  "answer",
  "already_decided",
  "already_started",
  "conflict",
  "goal_ended",
] as const;

const refused = (
  reason: Exclude<PlannerToolRefused["reason"], "duplicate">,
  detail: string,
): PlannerToolRefused =>
  new PlannerToolRefused({ reason, detail, duplicate_of: null });

/* ── What a planner may suggest a run on ─────────────────────────────────────── */

/**
 * One configured harness, as a planner reads it when choosing a suggestion.
 *
 * **There is no credential, no API key and no token in this shape, and that is a property
 * of the type rather than of the mapping.** `HarnessInstanceView` carries an `auth` field,
 * which is the three-valued literal `authenticated | unauthenticated | unknown` — a
 * statement about whether the harness says it can reach its provider, never a secret — and
 * even that is left out here, because whether a harness is *usable* is `ready` and a
 * planner has nothing to do with how it authenticates. `models` is the list of model ids
 * a run names, and nothing else about them: the option descriptors a picker needs are a
 * UI concern.
 *
 * The planner is reading this to fill `suggested_instance_id` and `suggested_model`, both
 * of which are **advisory** (the spec's decision 13). An unready instance is listed with
 * its reason rather than filtered out, for the same reason the browser's picker lists it:
 * a planner that suggested an instance which is down should see that it is down, and the
 * dispatch path falls back visibly anyway.
 */
export const PlannerHarnessWire = Schema.Struct({
  instance_id: Schema.String,
  /** `claude-code`, `pi`. Shown, never routed by. */
  driver: Schema.String,
  display_name: Schema.String,
  /** Whether a run may be sent here right now. */
  ready: Schema.Boolean,
  /** Why not, when it is not ready. Null when it is. */
  reason: Schema.NullOr(Schema.String),
  /** Whether a run that names no instance lands here. */
  is_default: Schema.Boolean,
  /** The model a run on this instance gets when it names none. Always in `models`. */
  default_model: Schema.String,
  /** Every model id this instance offers, in the form a suggestion names one. */
  models: Schema.Array(Schema.String),
});
export type PlannerHarnessWire = typeof PlannerHarnessWire.Type;

/**
 * The harness catalogue, as the planner toolkit sees it.
 *
 * **A service of its own rather than `HarnessResolver`, and the indirection is the
 * boundary.** The resolver holds built harnesses, and handing that to a tool layer would put a live harness in reach of a
 * handler that has no business driving one. This service answers exactly one question,
 * with exactly the fields on {@link PlannerHarnessWire}, so "no credential material
 * reaches the planner" is checkable by reading one mapping function.
 *
 * It also keeps `HarnessResolver` out of the MCP application layer's requirements, which
 * matters because that layer is built inside `HttpRouter.toWebHandler`'s own memo map: a
 * requirement there would be satisfied by a *second* resolver, a second set of built
 * harnesses. `ControlPlaneEndpoint` passes an instance across that boundary
 * instead, exactly as it does for `TargetStores`.
 */
export class PlannerHarnesses extends Context.Service<
  PlannerHarnesses,
  {
    readonly listed: Effect.Effect<readonly PlannerHarnessWire[]>;
    /**
     * The options a suggestion's model takes (fun fix 1, L5): the instance it names, or
     * the default one, and the model it names, or that instance's default. `undefined`
     * when either is not one this server has — the dispatch falls back visibly then — or
     * when the service was built from a wire list that carries none.
     */
    readonly optionsOf?: (
      instanceId: string | undefined,
      model: string | undefined,
    ) => SuggestedModel | undefined;
  }
>()("bit/mcp/PlannerHarnesses") {
  /**
   * A server with no agent harness configured.
   *
   * An empty list is the true answer, not a missing one: `HARNESS=0`, or a build with no
   * usable driver, really does offer nowhere to run. The tool says so in its own words
   * rather than failing, because a planner cannot fix it and an intent with no suggestion
   * is perfectly runnable later.
   */
  static readonly none: Layer.Layer<PlannerHarnesses> = Layer.succeed(
    PlannerHarnesses,
    PlannerHarnesses.of({ listed: Effect.succeed([]) }),
  );

  /**
   * The catalogue of an already-built resolver, reduced to the fields above.
   *
   * `listing` rather than `of`, which `Context.Service` already defines as the way to
   * build this service's value.
   */
  static readonly listing = (
    listings: readonly PlannerHarnessWire[],
  ): Layer.Layer<PlannerHarnesses> =>
    Layer.succeed(
      PlannerHarnesses,
      PlannerHarnesses.of({ listed: Effect.succeed(listings) }),
    );

  /**
   * The resolver's own listings, read on every ask rather than once at boot: each ready
   * harness is asked for its models first (fup, item 1), and the options a suggestion is
   * checked against are that same answer.
   */
  static readonly ofListings = (
    listings: readonly HarnessListing[],
  ): Layer.Layer<PlannerHarnesses> =>
    Layer.succeed(
      PlannerHarnesses,
      PlannerHarnesses.of({
        // Each instance on its own, a slow one waited for no longer than a read waits
        // (fuq, R1-L7): it keeps what it said last.
        listed: Effect.andThen(
          askListings(listings),
          Effect.sync(() => plannerHarnessesOf(listings)),
        ),
        optionsOf: (instanceId, model) => {
          const listing =
            instanceId === undefined
              ? listings.find((each) => each.isDefault)
              : listings.find(
                  (each) => each.instance.instanceId === instanceId,
                );
          if (listing === undefined) return undefined;
          const id = model ?? listing.instance.defaultModel;
          const entry = listedModelOf(listing.instance.models, id);
          if (entry === undefined) return undefined;
          return {
            instanceId: listing.instance.instanceId,
            model: id,
            descriptors: modelOptionDescriptors(entry),
          };
        },
      }),
    );
}

/** The model a suggestion lands on, and the options it takes. */
export interface SuggestedModel {
  readonly instanceId: string;
  readonly model: string;
  readonly descriptors: readonly ModelOptionDescriptor[];
}

/**
 * Why a planner's `suggested_model_options` cannot run as written on the model it lands on
 * (fun fix 1, L5), naming what that model offers; `undefined` when every value is one it
 * offers. Before this, an unoffered level was stored and dropped to the model's default at
 * dispatch with no word to the planner.
 */
export const suggestedOptionsProblem = (
  on: SuggestedModel,
  selections: readonly ModelOptionSelection[],
): string | undefined => {
  const where = `${on.model} on ${on.instanceId}`;
  for (const selection of selections) {
    const descriptor = on.descriptors.find((each) => each.id === selection.id);
    if (descriptor === undefined) {
      const takes = on.descriptors.map((each) => each.id);
      return `suggested_model_options sets ${selection.id}, which ${where} does not take; ${takes.length === 0 ? "it takes no options, so leave suggested_model_options out" : `it takes ${takes.join(", ")}`}.`;
    }
    const value = selection.value.trim();
    if (descriptor.type !== "select" || descriptor.options.length === 0)
      continue;
    if (descriptor.options.some((choice) => choice.id === value)) continue;
    return `suggested_model_options sets ${selection.id} to "${value}", which ${where} does not offer; it offers ${descriptor.options.map((choice) => choice.id).join(", ")}.`;
  }
  return undefined;
};

/**
 * The resolver's listings, reduced to what a planner may see.
 *
 * **The whole "no credential material" claim is this function, which is why it is here
 * and exported rather than inlined into a composition root.** It is a total mapping from
 * one shape to another with no spread anywhere in it: a field added to `HarnessListing` or
 * to `HarnessInstance` does not reach a planner until somebody writes a line here, and a
 * test can read every value this produces.
 *
 * The three things deliberately dropped: `instance.auth` (a three-valued statement about
 * provider reachability, not a secret, but nothing a planner acts on), `instance.installed`
 * (always true for a built instance, so it would say nothing), and each model's
 * `optionDescriptors` (a picker's concern; the planner names a model, and a
 * `suggested_model_options` value the model does not offer is refused by name, from
 * {@link PlannerHarnesses}' `optionsOf`, not from this list).
 *
 * `isReady` is imported as the pure predicate it is. That is a module dependency and not a
 * *service* one: {@link PlannerHarnesses} still carries a plain list, so the MCP
 * application layer has no `HarnessResolver` in its requirements and cannot cause a second
 * set of built harnesses to exist.
 */
export const plannerHarnessesOf = (
  listings: readonly HarnessListing[],
): readonly PlannerHarnessWire[] =>
  listings.map((listing) => ({
    instance_id: listing.instance.instanceId,
    driver: listing.instance.driver,
    display_name: listing.instance.displayName,
    ready: isReady(listing),
    reason: listing.reason ?? null,
    is_default: listing.isDefault,
    default_model: listing.instance.defaultModel,
    models: listing.instance.models.map((model) => model.id),
  }));

/* ── The creation tools: one per intent kind (findings loop F5) ─────────────── */

/**
 * The read-before-build rule (thin briefing fix 1, M2), one line each, as the tools that
 * enforce it and the reads that satisfy it state it.
 */
export const READ_BEFORE_ANCHOR_RULE =
  "Every anchor must be an observation read_observation returned to you in this round; an unread anchor refuses the whole call (the briefing line is not the record).";
/** Points close_draft at bit's closing-a-draft skill (`skills/catalogue.ts`). */
export const CLOSING_A_DRAFT_SKILL_HINT =
  "Open the closing-a-draft skill before your first close_draft: it has a worked reason.";

export const READ_BEFORE_CITE_RULE =
  "Every cited attempt must be one read_attempt returned to you in this round; an unread one refuses the whole call.";

/**
 * What every creation tool says about `nodes` (surface tree ST2): the same words on all
 * three, since the rule is the same whatever the kind.
 */
export const INTENT_NODES_LINES = [
  "NODES. nodes names the nodes of the target's surface tree this intent is about, each",
  "by its path exactly as the API structure in your briefing, or read_surface, prints",
  "it: an operation (GET shop.test:8080/api/orders/{id}), a path above it, or a host for",
  "work on the host as a whole. At least one. A path that names no node is refused with",
  "reason 'unknown_node', naming the nearest paths that exist.",
  READ_NODE_BEFORE_INTENT_RULE,
  "An unread node refuses the whole call with reason 'unread', naming each node, how many",
  "of its observations are unread and the read to make; make it and send the same call",
  "again. While the API structure says the tree has no",
  "node yet, pass an empty list: such an intent is about the target as a whole.",
];

const NODES_PARAMETER = Schema.Array(Schema.String).annotate({
  description:
    "The surface-tree nodes this intent is about, by path as the API structure prints them (a host is a node). At least one; each read in this round. Empty only while the tree has no node yet.",
});

/**
 * An intent's question points one way (fuq, R1-L5): a worker records whether the intent's
 * claim held, so a question that asks which of two alternatives is true has no claim for a
 * positive to assert. Said where a planner writes a question; nothing checks it.
 */
export const ONE_WAY_QUESTION =
  "One claim, asked one way: its yes is what a positive observation asserts. Never ask which of two alternatives holds (does it do A, or B?): two alternatives are two intents.";

export const CREATE_EXPLORATION_INTENT_DESCRIPTION = [
  "Create one EXPLORATION intent: a specific direction to investigate under the goal",
  "you are planning. An intent is a question a bounded test could speak to, not a task",
  "list. Its question points one way: one claim, whose yes is what a positive",
  "observation asserts; never which of two alternatives holds, since two alternatives",
  "are two intents. Its workers answer it with observations, which are knowledge; it has no",
  "result of its own. This is the ordinary intent. For a claim you want confirmed",
  "against markers you declare up front, use create_finding_intent; to have one",
  "statement about the target checked, use create_fact_check_intent.",
  "",
  "ANCHORING IS THE RULE THAT MATTERS. An intent anchors only to recorded",
  "observations, and only to ones under this goal. It can never anchor to another",
  "intent, to a goal, or to a hunch: an intent anchored to another intent is",
  "speculation about speculation. Leave anchor_observation_ids empty for a new",
  "top-level direction, which is legitimate and is how a goal with no evidence yet",
  "starts.",
  READ_BEFORE_ANCHOR_RULE,
  "",
  ...INTENT_NODES_LINES,
  "",
  "addresses_dimension takes the exact address of an untested dimension, as",
  "list_open_questions and your briefing print it (for example",
  "obs_000003_att_x#u1). Naming one does three things: the question's state becomes",
  "'scheduled' so a later round can tell 'nobody has looked' from 'work is out', an",
  "observation recorded under this intent may close that question even though",
  "another intent raised it, and this server can refuse a second live intent on the",
  "same dimension. Leave it out (or send null) when this direction answers no",
  "recorded question.",
  "",
  "YOUR BUDGET IS FINITE AND IS A PROPERTY OF THIS ROUND. The result tells you how",
  "many intents you have added and how many remain. When it is spent this tool is",
  "refused with reason 'budget_spent', and the right response is to stop adding and",
  "call record_round_disposition — not to retry with a new operation_id, which",
  "cannot raise it.",
  "",
  "A refusal of 'duplicate' names the intent you collided with and quotes its",
  "question, so choose a different dimension or add a top-level direction instead.",
  "",
  "suggested_instance_id and suggested_model are ADVISORY and never a pin: whoever",
  "runs this intent resolves their own choice first, then yours, then the server's",
  "default, and a suggestion naming a harness that is down is replaced and said so.",
  "Read list_harnesses before suggesting either. Omit both if you have no opinion.",
  "",
  "PROMOTING A DRAFT. Pass from_draft_id to promote a draft an earlier stage saved",
  "(read_drafts lists them); a draft becomes at most one intent. note says, in a",
  "sentence or two, what you kept or changed. needs_approval true holds the intent",
  "as proposed until the operator approves it — say why in approval_reason; the goal",
  "may require approval for every new intent anyway, and then it is held regardless.",
  "A side-quest draft (one with side_quest_why) is proposed to the operator when you",
  "promote it, as propose_intent proposes: held as proposed and marked a side-quest",
  "with the challenger's why, and refused, naming the intent, when this goal already",
  "has its question. A draft already promoted, closed or proposed (propose_intent with",
  "from_draft_id) is refused naming the intent it became, and spends no budget.",
  "worker_stages lists, in order, the chain stages whose harness and model run it:",
  "the stage that drafted it, stages that appended a suggestion to it, or your own.",
  "Leave it empty for the goal's default worker.",
  "",
  "worker_definition names the WORKER its workers run as: who each worker is and how",
  "it works. list_harnesses lists this target's workers by name, each with its",
  "description. Omit it for the goal's default worker. A worker's persona never",
  "changes its tools: every worker records observations and reads its own intent's",
  "attempts, whoever it is.",
  "",
  "worker_skills names the WORKER SKILLS its workers are handed: written procedures",
  "a worker opens when it is about to do what the skill describes. Your instructions",
  "list the ones this target offers, each with its description. Pass the names the",
  "test calls for, the most important first; its workers get exactly those. A name",
  "the target does not offer is refused, naming the ones you may choose. Omit it when",
  "none fits.",
  "",
  "The goal is taken from your credential and is not an argument here. operation_id",
  "is yours: reuse the same value to retry a call safely — a retry replays and does",
  "not spend budget twice — and a new value for a genuinely new intent.",
].join("\n");

export const CreateExplorationIntentArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and spends no budget; the same id with different arguments is refused as a conflict.",
  }),
  question: Schema.NonEmptyString.annotate({
    description: `The direction, as a question a bounded test could speak to. Not a task list. ${ONE_WAY_QUESTION}`,
  }),
  anchor_observation_ids: Schema.Array(Schema.String).annotate({
    description:
      "Observations under this goal that this direction came out of, in order. Empty means a new top-level direction.",
  }),
  nodes: NODES_PARAMETER,
  // How each "none" is read is shared (`optionalNone`, `@bit/contracts`): absent and null
  // mean the same, and an address also takes z.ai's "null" (optional nulls, 2026-11-27).
  addresses_dimension: optionalNoneId(Schema.String, {
    description:
      "The exact address of the untested dimension this intent answers. Omit it (or null) for none.",
  }),
  // Names, never spelled "null": the word is none (optional-nulls review L1).
  suggested_instance_id: optionalNoneId(Schema.NonEmptyString),
  suggested_model: optionalNoneId(Schema.NonEmptyString),
  suggested_model_options: optionalNone(Schema.Array(ModelOptionSelection)),
  from_draft_id: optionalNoneId(Schema.NonEmptyString, {
    description:
      "The draft this intent promotes, from read_drafts. Omit for a direction no draft named.",
  }),
  note: optionalNone(Schema.String, {
    description:
      "What you kept or changed from the draft, in a sentence or two.",
  }),
  needs_approval: optionalNone(Schema.Boolean, {
    description:
      "True holds it as proposed until the operator approves it. Say why in approval_reason.",
  }),
  approval_reason: optionalNone(Schema.String),
  worker_stages: optionalNone(Schema.Array(Schema.Int), {
    description:
      "Chain stage numbers whose harness and model run it, in order. Empty: the goal's default worker.",
  }),
  worker_definition: optionalNoneId(Schema.NonEmptyString, {
    description:
      "The worker its workers run as, by name, from list_harnesses' worker_definitions. Omit for the goal's default worker.",
  }),
  /*
   * A list of names, or anything else (F3 review 1, L3): what is not a list of names is
   * answered by the handler — the word "null" as none, the rest refused with the names the
   * target offers — where a decoder refusal could name none of them. See `chosenSkills`.
   */
  worker_skills: optionalNone(
    Schema.Union([Schema.Array(Schema.NonEmptyString), Schema.Unknown]),
    {
      description:
        "The worker skills its workers are handed: a list of names from the WORKER SKILLS list in your instructions, the most important first. Omit it (or null) for none.",
    },
  ),
});

/**
 * What `create_exploration_intent`'s `worker_skills` chose: the names, `undefined` for none, or `malformed`
 * for a value that is not a list of names. A list can never mean the word "null" or an empty
 * string, so both read as none (the optional-nulls rule, as for an id).
 */
export const chosenSkills = (
  value: unknown,
): readonly string[] | undefined | "malformed" => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string")
    return value.trim() === "" || isNullWord(value) ? undefined : "malformed";
  return Array.isArray(value) &&
    value.every(
      (each): each is string => typeof each === "string" && each !== "",
    )
    ? value
    : "malformed";
};

export const CreateIntentOutcome = Schema.Struct({
  intent_id: Schema.String,
  goal_id: Schema.String,
  anchored_to: Schema.Array(Schema.String),
  /** The dimension row the address resolved to, or null when none was declared. */
  addresses_dimension_id: Schema.NullOr(Schema.String),
  top_level: Schema.Boolean,
  /** True when this call replayed an earlier one rather than writing anew. */
  replayed: Schema.Boolean,
  /** How many intents this round may add in total. */
  budget: Schema.Int,
  /** How many it has added, this one included. */
  intents_added: Schema.Int,
  /** How many more it may add. Zero means the next call is refused. */
  intents_remaining: Schema.Int,
  /** `proposed` when it waits for the operator's approval, else `open`. */
  status: Schema.String,
  /** What it was created as: the tool's own kind. */
  kind: IntentKind,
  /** The nodes it names, by the path each resolved to, in order (surface tree ST2). */
  nodes: Schema.Array(Schema.String),
});

export const CreateExplorationIntent = Tool.make("create_exploration_intent", {
  description: CREATE_EXPLORATION_INTENT_DESCRIPTION,
  parameters: CreateExplorationIntentArgs,
  success: CreateIntentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** What the two newer creation tools share with the first: who runs the intent, and how. */
const createdIntentFields = {
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and spends no budget; the same id with different arguments is refused as a conflict.",
  }),
  nodes: NODES_PARAMETER,
  worker_skills: optionalNone(
    Schema.Union([Schema.Array(Schema.NonEmptyString), Schema.Unknown]),
    {
      description:
        "The worker skills its workers are handed: a list of names from the WORKER SKILLS list in your instructions, the most important first. Omit it (or null) for none.",
    },
  ),
  worker_definition: optionalNoneId(Schema.NonEmptyString, {
    description:
      "The worker its workers run as, by name, from list_harnesses' worker_definitions. Omit for the goal's default worker.",
  }),
  needs_approval: optionalNone(Schema.Boolean, {
    description:
      "True holds it as proposed until the operator approves it. Say why in approval_reason.",
  }),
  approval_reason: optionalNone(Schema.String),
};

/**
 * `propose_intent` (findings loop F8b): a side-quest for the operator. The rule it carries is
 * the briefing's (`SIDE_QUEST_RULE` in @bit/prompts); this says how to send one and what comes back.
 */
export const PROPOSE_INTENT_DESCRIPTION = [
  "Propose a SIDE-QUEST to the operator: one exploration intent that is OUTSIDE this goal's",
  "objective but worth testing — typically something a goal this goal reads shows you. It",
  "is not run: it waits as proposed until the operator approves it (it then opens in this",
  "goal) or declines it with a reason. Use it instead of creating such a direction as this",
  "goal's own intent, and instead of dropping it. For a direction inside the objective,",
  "use create_exploration_intent.",
  "",
  "why says, in a sentence or two, why it is outside this goal's objective and why it is",
  "worth testing anyway. The operator reads it when deciding.",
  "",
  "A question this goal already has — a side-quest proposed or declined, or an intent",
  "proposed, open, running or rejected, compared word for word, ignoring spacing and the",
  "punctuation that ends it — is not proposed twice: the answer names that intent with",
  "existing: true, its status and, for a rejected one, the operator's reason, and nothing",
  "is created.",
  "Do not propose it again in other words.",
  "",
  "A new proposal counts against this round's intent limit, as any intent does.",
  "",
  "from_draft_id: when the side-quest came from a draft an earlier stage saved (read_drafts;",
  "a challenger's side-quest draft carries side_quest_why), pass that draft's id. The",
  "draft is then linked to this proposal, as promoting it would link it: a draft is one",
  "proposal or intent, so proposing it again answers with this one, and promoting it is",
  "refused naming this one. Omit it for a side-quest no draft named.",
  "",
  ...INTENT_NODES_LINES,
  "",
  "anchor_observation_ids may name the observations, of this goal or of a goal it reads,",
  "that showed it to you, each read with read_observation in this round. Leave it empty",
  "otherwise.",
  "",
  "operation_id is yours: reuse it to retry safely; a retry answers what the first call",
  "answered. A new value for a genuinely new proposal.",
].join("\n");

export const ProposeIntentArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused as a conflict.",
  }),
  question: Schema.NonEmptyString.annotate({
    description: `The side-quest, as a question a bounded test could speak to. Not a task list. ${ONE_WAY_QUESTION}`,
  }),
  why: Schema.NonEmptyString.annotate({
    description:
      "Why it is outside this goal's objective, and why it is worth testing anyway. The operator reads it.",
  }),
  nodes: NODES_PARAMETER,
  anchor_observation_ids: optionalNone(Schema.Array(Schema.String), {
    description:
      "Observations, of this goal or a goal it reads, that showed it to you; each read this round. Omit for none.",
  }),
  from_draft_id: optionalNoneId(Schema.NonEmptyString, {
    description:
      "The draft this side-quest came from, from read_drafts: it is linked to the proposal. Omit when no draft named it.",
  }),
});

export const ProposeIntentOutcome = Schema.Struct({
  intent_id: Schema.String,
  /** `proposed` for a new one; an existing intent's own status. */
  status: IntentStatus,
  /** True when the question was already there: nothing was created. */
  existing: Schema.Boolean,
  /** An existing intent's question, verbatim; the proposal's own for a new one. */
  question: Schema.String,
  /** A rejected existing intent's reason from the operator; null otherwise. */
  rejection_reason: Schema.NullOr(Schema.String),
  nodes: Schema.Array(Schema.String),
  replayed: Schema.Boolean,
  budget: Schema.Int,
  intents_added: Schema.Int,
  intents_remaining: Schema.Int,
});

export const ProposeIntent = Tool.make("propose_intent", {
  description: PROPOSE_INTENT_DESCRIPTION,
  parameters: ProposeIntentArgs,
  success: ProposeIntentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const CREATE_FINDING_INTENT_DESCRIPTION = [
  "Create one FINDING intent: a claim you want confirmed, or shown not to hold,",
  "against markers you declare now, before any worker runs. Use it when exploration",
  "observations point at one flaw; an open question belongs in",
  "create_exploration_intent.",
  "",
  "question is the CLAIM, in one sentence: which request, as whom, produces what it",
  "should not. A finding intent confirms a claim; it does not answer a question.",
  "",
  "THE MARKERS ARE FIXED ONCE CREATED, and a worker checks each one:",
  "  present_markers   — what a worker sees in a response when the claim holds: a",
  "                      field, a status, a value it can point at.",
  "  absent_markers    — what it sees when the claim is false: a refusal status, an",
  "                      empty collection. Not merely the lack of the present marker.",
  "  negative_controls — the request that proves the test itself worked, whatever the",
  "                      answer: the owner's own request succeeding, a signed-out",
  "                      request refused. A worker's 'markers absent' counts only when",
  "                      every control held; otherwise it is recorded inconclusive.",
  "Give at least one of each, each one thing in a sentence or two.",
  "",
  "linked_intent_ids names the exploration intents of this goal the claim builds on,",
  "by id (list_intents gives them). At least one, and each must already have at least",
  "one observation — it need not be completed. Its workers must read every linked",
  "intent before they record anything. An intent of another goal, a finding intent, or",
  "an intent with no observation is refused with reason 'linked_intents'.",
  "",
  "A worker that sees a present marker records it as a positive observation and ends",
  "Positive. One that finds the markers absent ends Negative, and the next worker of",
  "the intent re-runs them: one worker's no is a weak no. The briefing then names the",
  "intent on one line with how many workers reached that result; read_intent gives",
  "the rest.",
  "",
  ...INTENT_NODES_LINES,
  "",
  "It counts against this round's intent budget like any intent. worker_skills,",
  "worker_definition, needs_approval and operation_id mean what they mean on",
  "create_exploration_intent.",
].join("\n");

export const CreateFindingIntentArgs = Schema.Struct({
  ...createdIntentFields,
  question: Schema.NonEmptyString.annotate({
    description: `The claim to confirm, in one sentence: which request, as whom, produces what it should not. ${ONE_WAY_QUESTION}`,
  }),
  present_markers: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "What a worker sees when the claim holds. At least one; each one thing it can point at in a response.",
  }),
  absent_markers: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "What a worker sees when the claim is false — not merely the lack of the present marker. At least one.",
  }),
  negative_controls: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "The request that proves the test itself worked, whatever the answer. At least one.",
  }),
  linked_intent_ids: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "The exploration intents of this goal the claim builds on, by id. At least one; each needs at least one observation.",
  }),
});

export const CreateFindingIntent = Tool.make("create_finding_intent", {
  description: CREATE_FINDING_INTENT_DESCRIPTION,
  parameters: CreateFindingIntentArgs,
  success: CreateIntentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * `create_fact_check_intent`: the planner states what is to be checked itself, and names the
 * operator fact it tests when it tests one (`fact_id`, surface tree ST4). A check approves
 * nothing; one that disagrees with the fact it names marks that fact contradicted until the
 * operator decides.
 *
 * It says what a statement is **held to** (F5 review 2, N7). The triager checks every
 * clause of the statement against the stored requests the worker cites, and a planner
 * would not guess how far that reaches: seen live, the true statement "On the harmless
 * local lab the operator runs at …, GET /api/limits documents …" was dismissed — no
 * request shows whose lab it is — and read *checked: not confirmed*; worded plainly, the
 * same fact was confirmed.
 */
export const CREATE_FACT_CHECK_INTENT_DESCRIPTION = [
  "Create one FACT-CHECK intent: have a worker check one statement about how the",
  "target behaves — a rate limit, which header carries the tenant, which accounts",
  "exist — before intents are written that depend on it.",
  "",
  "statement is what is to be checked, as one measurable sentence a worker can",
  "confirm or fail to confirm with a handful of requests. A statement contains only",
  "what a stored request can show, because every clause of it is checked against the",
  "requests the worker cites: whose target it is, why it is tested and anything else no",
  "response shows belongs in question, or a true statement reads not confirmed.",
  "question says how: what the worker should measure, and what it must see for yes and",
  "for no. Write it so the check can come out either way; a statement about a flaw",
  "belongs in create_finding_intent.",
  "",
  "Its worker ends with fact_check_result 'confirmed' or 'not_confirmed'. A confirmed",
  "result is checked by a triager against the requests the worker cites before it",
  "counts. The briefing lists each fact check on one line with what came of it;",
  "read_intent gives the rest. A confirmed check changes nothing by itself: no agent",
  "saves a fact.",
  "",
  "fact_id names the operator fact the statement tests, by its id as the FACTS block",
  "or read_facts prints it; leave it out when the statement is not one of them. A",
  "check of that fact which ends not_confirmed with verdict negative marks the fact",
  "contradicted for every agent until the operator decides.",
  "",
  ...INTENT_NODES_LINES,
  "",
  "It counts against this round's intent budget like any intent. worker_skills,",
  "worker_definition, needs_approval and operation_id mean what they mean on",
  "create_exploration_intent.",
].join("\n");

export const CreateFactCheckIntentArgs = Schema.Struct({
  ...createdIntentFields,
  statement: Schema.NonEmptyString.annotate({
    description:
      "What is to be checked, as one measurable sentence about how the target behaves: only what a stored request can show, since every clause of it is checked.",
  }),
  fact_id: Schema.optional(Schema.String).annotate({
    description:
      "The operator fact this statement tests, by its id as the FACTS block or read_facts prints it. Leave it out when the statement is not one of the operator's facts.",
  }),
  question: Schema.NonEmptyString.annotate({
    description:
      "How to check it: what the worker should measure, and what it must see for yes and for no.",
  }),
});

export const CreateFactCheckIntent = Tool.make("create_fact_check_intent", {
  description: CREATE_FACT_CHECK_INTENT_DESCRIPTION,
  parameters: CreateFactCheckIntentArgs,
  success: CreateIntentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── record_round_disposition ────────────────────────────────────────────────── */

export const RECORD_DISPOSITION_DESCRIPTION = [
  "Record what this round of planning concluded. Call it exactly once, as the last",
  "thing you do, whether or not you added any intents.",
  "",
  "  actionable            — you added intents that are worth running now.",
  "  waiting               — there is nothing useful to add until work already out",
  "                          comes back. Say in the rationale what you are waiting",
  "                          for.",
  "  no_useful_next_action — a considered judgement that there is nothing worth",
  "                          doing here. This is not the same as recording nothing:",
  "                          it is an answer, and the rationale is what makes it one.",
  "                          It never ends the goal: it tells the operator you are",
  "                          out of ideas.",
  "  objective_met         — the goal's objective is established by the evidence",
  "                          already recorded. THIS ENDS THE GOAL as met. No further",
  "                          work is dispatched under it and no later round is",
  "                          opened on it. Use it only when the recorded",
  "                          observations support the objective, not when you have",
  "                          run out of ideas — that is no_useful_next_action.",
  "  ruled_out             — the objective's answer is a confident NO: every path",
  "                          worth trying was tried and none worked. THIS ENDS THE",
  "                          GOAL as not met.",
  "",
  "A close states its basis, and it is checked before anything is recorded. The",
  "briefing's head says whether the goal ends on a finding and gives its ending",
  "criteria, when the operator set any.",
  "",
  "  objective_met on a goal that ENDS ON A FINDING: name the accepted finding(s) it",
  "    rests on in finding_ids. A positive observation is not a finding. With no",
  "    accepted finding the close is refused: open a finding intent on the positive",
  "    (create_finding_intent), record 'waiting', and close the goal once its",
  "    finding is accepted.",
  "  objective_met on a KNOWLEDGE goal (it does not end on a finding): name the",
  "    findings in finding_ids, or say in no_finding_reason why it is met with no",
  "    finding. When the goal has a criterion for a confident positive, cite the",
  "    observations that satisfy it in observation_ids.",
  "  ruled_out: cite the goal's own NEGATIVE observations in observation_ids. It is",
  "    refused while an intent of the goal is open or claimed, or a positive of the",
  "    goal is not settled. In the rationale, list the paths covered and anything",
  "    left untested, with why.",
  "",
  "When the goal has a criterion for the close you record, the rationale says how the",
  "cited evidence satisfies it. A refused close records nothing: read the refusal and",
  "record another disposition.",
  "",
  "The rationale is stored with the disposition and is read by an operator rather",
  "than by a machine. Say what you concluded and from what; for objective_met and",
  "ruled_out it becomes the goal's own end reason.",
  "",
  "To pause the goal, call pause_goal in place of this tool.",
  "",
  "A round concludes once. A second call is refused as a conflict naming what was",
  "already recorded. This tool still works when your intent budget is spent — that",
  "is exactly when you should be calling it.",
].join("\n");

export const RecordDispositionArgs = Schema.Struct({
  disposition: PlannedDisposition.annotate({
    description: "What this round concluded. See the tool description.",
  }),
  rationale: Schema.NonEmptyString.annotate({
    description:
      "Why, in your own words. For objective_met and ruled_out this becomes the goal's end reason.",
  }),
  finding_ids: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description:
      'objective_met only: the accepted findings of this goal the close rests on, e.g. ["F-3"]. Required on a goal that ends on a finding.',
  }),
  observation_ids: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description:
      "The goal's own observations the close cites. ruled_out: the negative observations that rule the objective out (required). objective_met: the evidence for the goal's positive criterion.",
  }),
  no_finding_reason: optionalNone(Schema.String, {
    description:
      "objective_met on a knowledge goal with no finding: why it is met with no finding.",
  }),
});

export const RecordDispositionOutcome = Schema.Struct({
  round_id: Schema.String,
  goal_id: Schema.String,
  disposition: PlannedDisposition,
  /**
   * Whether this call ended the goal.
   *
   * True only for `objective_met` or `ruled_out` that found the goal still active. False for
   * the other three, and false for a close on a goal an operator had already ended —
   * which is not an error: the round's conclusion is true either way, and the disposition
   * is recorded.
   */
  goal_ended: Schema.Boolean,
  /** How many intents this round added before concluding. */
  intents_added: Schema.Int,
  /** Said when the end waits for the round's fallback main agent. */
  note: Schema.optionalKey(Schema.String),
});

/** What a main agent is told when its end waits for the fallback's judgement. */
export const HELD_END_NOTE =
  "Recorded. Another agent looks at this round once you are done, and the end takes effect after that. Nothing more is asked of you: end your turn.";

export const RecordRoundDisposition = Tool.make("record_round_disposition", {
  description: RECORD_DISPOSITION_DESCRIPTION,
  parameters: RecordDispositionArgs,
  success: RecordDispositionOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── pause_goal (round savepause1) ───────────────────────────────────────────── */

export const PauseGoalArgs = Schema.Struct({
  reason: Schema.NonEmptyString.annotate({
    description: PAUSE_REASON_PARAMETER,
  }),
  constraint_id: optionalNone(Schema.String, {
    description: PAUSE_CONSTRAINT_PARAMETER,
  }),
});

export const PauseGoalOutcome = Schema.Struct({
  round_id: Schema.String,
  goal_id: Schema.String,
  /** When the goal pauses, and that the agent's work is done. */
  note: Schema.String,
});

export const PauseGoal = Tool.make("pause_goal", {
  description: PAUSE_GOAL_DESCRIPTION,
  parameters: PauseGoalArgs,
  success: PauseGoalOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** `pause_goal`'s one body, for a round's main agent, its fallback and its butler. */
export const pauseGoalFor = (
  stores: TargetStores["Service"],
  caller: RoundCaller | ButlerCaller,
  input: typeof PauseGoalArgs.Type,
) =>
  Effect.map(
    onCallersStore(stores, caller.targetId, (store) =>
      store.recordRoundPause(caller, {
        reason: input.reason,
        constraintId: input.constraint_id ?? null,
      }),
    ),
    ({ roundId, held }) => ({
      round_id: roundId,
      goal_id: caller.goalId,
      note: held ? PAUSE_HELD_NOTE : PAUSE_RECORDED_NOTE,
    }),
  );

/* ── The reads ───────────────────────────────────────────────────────────────── */

export const PlannerIntentWire = Schema.Struct({
  intent_id: Schema.String,
  question: Schema.String,
  status: IntentStatus,
  /** The observations it came out of, in order. Empty is a top-level direction. */
  anchored_to: Schema.Array(Schema.String),
  /** The dimension address it declared, or null. */
  addresses_dimension: Schema.NullOr(Schema.String),
  /** Attempts made against it so far, settled or not. */
  attempts: Schema.Int,
  /** The worker skills chosen for it, by name, in order (findings loop F3). */
  worker_skills: Schema.Array(Schema.String),
  /** What it is for (findings loop F5); read_intent gives a non-exploration one in full. */
  kind: IntentKind,
  /** The surface-tree nodes it names, by path as the tree stands now (surface tree ST2). */
  nodes: Schema.Array(Schema.String),
  /**
   * A side-quest (findings loop F8b): the main agent's why. Absent for any other intent. A
   * side-quest the operator approved is an ordinary intent that still carries it.
   */
  side_quest_why: Schema.optionalKey(Schema.String),
  /** No worker answered it and at least one refused (round workerfb1): what. Else absent. */
  no_answer: Schema.optionalKey(Schema.String),
  /** A declined proposal's reason from the operator (F8b). Absent otherwise. */
  declined_reason: Schema.optionalKey(Schema.String),
});

/** What a page of `list_intents` takes after `include_finished` (ST4b, item 1). */
export const INTENT_PAGE_ARGS = {
  after: optionalNone(Schema.String, {
    description:
      "For the next page: the cursor the page before answered — the last intent id it listed. Omit it (or null) for the first page.",
  }),
  limit: optionalCount(
    `How many intents a page holds at most, 1 to ${String(LIST_PAGE_MAX)}. Omit it (or null) for ${String(LIST_PAGE_DEFAULT)}. A page also stops early rather than grow past what you can read in one piece.`,
  ),
};

/** What a page of a list read answers beside its entries (ST4b, item 1). */
export const PAGE_FIELDS = {
  /** How many entries the read holds in all (for `list_intents`, those the filter keeps). */
  total: Schema.Int,
  /** How many this page carries. */
  returned: Schema.Int,
  /** How many come after this page. */
  remaining: Schema.Int,
  /**
   * While entries remain: how many, that they are the newer ones, and the exact call for
   * the next page (ST5 F3); null on the last page.
   */
  next: Schema.NullOr(Schema.String),
  /**
   * The last entry this page lists — an id or an address — to pass as `after` for the next
   * page or, kept, for what came after it (one name for the three reads, ST4b review 2).
   * When nothing was listed it is the `after` that was passed; null only when nothing was
   * listed and none was passed.
   */
  cursor: Schema.NullOr(Schema.String),
};

export const ListIntentsArgs = Schema.Struct({
  include_finished: optionalNone(Schema.Boolean),
  ...INTENT_PAGE_ARGS,
});

export const ListIntentsOutcome = Schema.Struct({
  goal_id: Schema.String,
  /** Oldest first. */
  intents: Schema.Array(PlannerIntentWire),
  /** How many of this goal's intents were left out because they are finished. */
  finished_omitted: Schema.Int,
  ...PAGE_FIELDS,
});

/** The paging paragraph both `list_intents` describe (ST4b, item 1). */
export const LIST_INTENTS_PAGING = [
  ...listPagingLines("intent"),
  "A briefing that lists only some of the intents says so on a line that names this",
  "read.",
];

export const ListIntents = Tool.make("list_intents", {
  description: [
    "The intents already under the goal you are planning, oldest first, with the",
    "state of the work on each. Read live: it includes intents you added in this",
    "round.",
    "",
    "By default it lists only the ones nobody has concluded — proposed, open and",
    "claimed — and says how many finished ones it left out. Pass",
    "include_finished: true to see answered and abandoned ones too. A status of",
    "'answered' means one attempt succeeded and recorded something; whether that",
    "something answers the question is a judgement nothing here makes.",
    "",
    ...LIST_INTENTS_PAGING,
  ].join("\n"),
  parameters: ListIntentsArgs,
  success: ListIntentsOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** A waiting intent's place, and why the order is what it is, in a `list_intents` answer. */
export const RUN_ORDER_FIELDS = {
  /** On an intent that waits to start: its place among the goal's, 1 starts next. */
  entry: { runs_next: Schema.optionalKey(Schema.Int) },
  /** The order a planner round saved last; null when none is saved (oldest first). */
  answer: {
    run_order: Schema.NullOr(
      Schema.Struct({ round: Schema.Int, reason: Schema.String }),
    ),
  },
} as const;

/** What {@link RUN_ORDER_FIELDS} mean, for the two roles that are given them. */
export const RUN_ORDER_LINES = [
  "runs_next is an intent's place among those that wait to start: 1 starts next, as soon",
  "as there is room. An intent without it does not wait: it runs, it ended, or the operator",
  "or a triage decides about it first. run_order says which round set the order last and",
  "why; null means nobody did, and they start oldest first.",
] as const;

/**
 * The main agent's `list_intents` (round intentorder): the same read, with each waiting
 * intent's place in the order they start. A challenger keeps {@link ListIntents}: it orders
 * nothing.
 */
export const PlannerListIntents = Tool.make("list_intents", {
  description: [ListIntents.description, "", ...RUN_ORDER_LINES].join("\n"),
  parameters: ListIntentsArgs,
  success: Schema.Struct({
    ...ListIntentsOutcome.fields,
    ...RUN_ORDER_FIELDS.answer,
    intents: Schema.Array(
      Schema.Struct({ ...PlannerIntentWire.fields, ...RUN_ORDER_FIELDS.entry }),
    ),
  }),
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const PlannerObservationWire = Schema.Struct({
  observation_id: Schema.String,
  /**
   * The goal it was recorded under, when that is a goal this one reads (surface tree ST4):
   * absent for the goal's own.
   */
  goal_id: Schema.optionalKey(Schema.String),
  /** The later observation that supersedes it, judged over what this goal reads; absent: none. */
  superseded_by: Schema.optionalKey(Schema.String),
  /** The graph's own order. Higher is later. */
  sequence: Schema.Int,
  intent_id: Schema.String,
  /** Which record format this row holds: `caseBased` or `summary`. */
  record_format: Schema.Literals(["caseBased", "summary"]),
  tested_claim: Schema.String,
  outcome: ObservationOutcome,
  /** Why an inconclusive outcome is inconclusive (findings loop F1); absent for none. */
  inconclusive_reason: Schema.optionalKey(InconclusiveReason),
  /** Its worker's model refused part of the test: it counts for no answer. Absent otherwise. */
  worker_refused: Schema.optionalKey(Schema.String),
  /** The worker's one line (thin briefing 1); null before `0022`. */
  result_line: Schema.NullOr(Schema.String),
  interpretation: Schema.String,
  limitations: Schema.Array(Schema.String),
  /**
   * Each with the exact address `create_exploration_intent`'s `addresses_dimension` takes —
   * for this goal's own. Another goal's come without one (ST4b, ST4 review 2 RV2-N1): only
   * that goal's planner takes them on.
   */
  untested_dimensions: Schema.Array(
    Schema.Struct({
      address: Schema.optionalKey(Schema.String),
      dimension: Schema.String,
    }),
  ),
});

export const ListObservationsArgs = Schema.Struct({
  after: optionalNone(Schema.String, {
    description:
      "For the next page: the cursor the page before answered — the last observation id it listed. Only observations recorded after it are listed. Omit it (or null) for the first page.",
  }),
  limit: optionalCount(
    `How many observations a page holds at most, 1 to ${String(LIST_PAGE_MAX)}. Omit it (or null) for ${String(LIST_PAGE_DEFAULT)}. A page also stops early rather than grow past what you can read in one piece.`,
  ),
});

export const ListObservationsOutcome = Schema.Struct({
  goal_id: Schema.String,
  /** The graph sequence this read saw. Provenance; the graph can move on. */
  graph_sequence: Schema.Int,
  /** Oldest first. */
  observations: Schema.Array(PlannerObservationWire),
  // Its cursor is an observation id (ST4b fix 1, RV-L2): one a model cannot make up, where
  // it did make up a sequence number.
  ...PAGE_FIELDS,
});

/** The paging paragraph every `list_observations` describes (ST4b, item 1). */
export const LIST_OBSERVATIONS_PAGING = [
  ...listPagingLines("observation"),
  "A briefing that lists only some of the observations says so on a line that names",
  "this read.",
];

export const ListObservations = Tool.make("list_observations", {
  description: [
    "Every observation recorded under the goal you are planning, and under each goal it",
    "reads, oldest first, as a digest: what was tested, how it came out, what the worker",
    "read into it, and the untested dimensions it left with their addresses. Another",
    "goal's names it in goal_id, and its dimensions come without an address: they are",
    "that goal's to take on. superseded_by names a later one that supersedes it.",
    "",
    "THIS IS NOT THE RECORD. The full record — cases, actors, ordered actions,",
    "per-action counts — is one read_observation call away. Use this tool to read the",
    "graph LIVE: to see",
    "an observation a worker recorded after your briefing was built, and to get the",
    "dimension addresses you need for create_exploration_intent.",
    "",
    "An outcome is relative to its tested_claim alone. 'negative' means the claim was",
    "not supported under the cases that were run — never an unbounded 'not",
    "vulnerable' — and 'inconclusive' means the test could not decide it; an",
    "inconclusive observation names why in inconclusive_reason.",
    "",
    ...LIST_OBSERVATIONS_PAGING,
  ].join("\n"),
  parameters: ListObservationsArgs,
  success: ListObservationsOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ReadObservationArgs = Schema.Struct({
  observation_id: Schema.NonEmptyString.annotate({
    description:
      "An observation id of this goal, as the briefing names it (obs_…).",
  }),
});

/**
 * An untested dimension as `read_observation` gives it: {@link PlannerQuestionWire}, with no
 * address on another goal's observation (ST4b, ST4 review 2 RV2-N1) — a reader cannot
 * take it on, and an address offered is an address tried.
 */
const ReadQuestionWire = Schema.Struct({
  /** What `create_exploration_intent`'s `addresses_dimension` takes; absent for another goal's. */
  address: Schema.optionalKey(Schema.String),
  dimension: Schema.String,
  status: FollowUpStatus,
  raised_by_observation_id: Schema.String,
  addressed_by_observation_ids: Schema.Array(Schema.String),
  scheduled_by_intent_ids: Schema.Array(Schema.String),
  work_still_out: Schema.Boolean,
});

export const PlannerQuestionWire = Schema.Struct({
  /** What `create_exploration_intent`'s `addresses_dimension` takes, verbatim. */
  address: Schema.String,
  /** The sentence the worker wrote. */
  dimension: Schema.String,
  /** The path of the node it is about (encv): what an intent taking it on names. */
  about: Schema.optionalKey(Schema.String),
  status: FollowUpStatus,
  /** The observation that recorded it as untested. */
  raised_by_observation_id: Schema.String,
  /** Later observations that explicitly named this address, oldest first. */
  addressed_by_observation_ids: Schema.Array(Schema.String),
  /** Intents that declared they address it, oldest first. */
  scheduled_by_intent_ids: Schema.Array(Schema.String),
  /** True while any work on a scheduling intent could still produce an answer. */
  work_still_out: Schema.Boolean,
});

export const ReadObservationOutcome = Schema.Struct({
  goal_id: Schema.String,
  observation_id: Schema.String,
  intent_id: Schema.String,
  /** The attempt that recorded it (thin briefing 5): read_attempt gives its folder. */
  attempt_id: Schema.String,
  sequence: Schema.Int,
  outcome: ObservationOutcome,
  /** Why an inconclusive outcome is inconclusive (findings loop F1); absent for none. */
  inconclusive_reason: Schema.optionalKey(InconclusiveReason),
  /**
   * The full record — the same body a worker's intent briefing prints — followed by the
   * untested dimensions it raised, each with its address and where it stands now (goal
   * port G2 fix 2) — or a line saying it raised none.
   */
  record: Schema.String,
  /**
   * The untested dimensions it raised, as `list_open_questions` gives them; another goal's
   * without an address.
   */
  untested_dimensions: Schema.Array(ReadQuestionWire),
  /**
   * Where a positive's triage stands, in one line (findings loop F4): valid, or pending
   * with why it could not be checked — a pending one holds its intent open. Absent for an
   * observation that was not triaged.
   */
  triage: Schema.optionalKey(Schema.String),
  /** The stored proxy requests it cites, in one line; absent when it cites none. */
  cited_requests: Schema.optionalKey(Schema.String),
  /** Its worker's model refused part of the test: it counts for no answer. Absent otherwise. */
  worker_refused: Schema.optionalKey(Schema.String),
  /**
   * What it reached through its assets (execution contexts), a line each; one the operator
   * took back says so. Absent when it recorded none.
   */
  connections: Schema.optionalKey(Schema.Array(Schema.String)),
});

/**
 * One observation of the caller's goal in full (goal port G2): the counterpart to the
 * briefing naming each observation on one line and printing no body (thin briefing 2). Scoped by the credential's goal: an id of
 * another goal — or none at all — is refused the same way, naming nothing of it. A read:
 * not held back by the task gate.
 */
const READ_OBSERVATION_LINES = [
  "One observation of the goal you are working on, in full: its claim, outcome, the",
  "assets it linked, every case with its actors and ordered actions, the worker's",
  "interpretation and its limitations — then the untested dimensions it raised, each",
  "with its address and where it stands now (who addressed it, which intents took it",
  "on).",
  "",
  "The briefing names every observation of the goal on one line and prints no full",
  "record. Read one here before you build on it, close against it or contradict it.",
  "Only observations of this goal and of the goals it reads can be read; another goal's",
  "untested dimensions come without an address, as they are that goal's to take on.",
];

export const ReadObservation = Tool.make("read_observation", {
  description: READ_OBSERVATION_LINES.join("\n"),
  parameters: ReadObservationArgs,
  success: ReadObservationOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * The main agent's `read_observation` (thin briefing fix 1, M2): the same read, with the
 * line saying that `create_exploration_intent` accepts only anchors it returned this round. A challenger
 * keeps {@link ReadObservation}: it adds no intent, so the rule is not its.
 */
export const PlannerReadObservation = Tool.make("read_observation", {
  description: [
    ...READ_OBSERVATION_LINES,
    "create_exploration_intent accepts an anchor only after this tool returned it to you in this round.",
  ].join("\n"),
  parameters: ReadObservationArgs,
  success: ReadObservationOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * The main agent's `read_attempt` (thin briefing fix 1, M2): the same read, with the line
 * saying that a closure cites only attempts it returned this round.
 */
export const PlannerReadAttempt = Tool.make("read_attempt", {
  description: [
    READ_ATTEMPT_DESCRIPTION,
    "close_draft and withdraw_intent cite an attempt only after this tool returned it to you in this round.",
  ].join("\n"),
  parameters: ReadAttemptArgs,
  success: ReadAttemptOutcome,
  failure: AttemptReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * `read_observation`'s answer, for any role scoped to one goal: the observation if it is
 * the goal's or a goal's it reads (surface tree ST4), else `undefined` — an id of any other
 * goal reads exactly like an unknown one. `goal_id` names the goal it was recorded under.
 */
export const readGoalObservation = (
  store: ObservationStore["Service"],
  readerGoalId: string,
  observationId: string,
) =>
  Effect.gen(function* () {
    let goalId = readerGoalId;
    let observations: readonly Observation[] = [];
    let found: Observation | undefined;
    for (const each of yield* store.readableGoals(readerGoalId)) {
      observations = yield* store.observationsForGoal(each);
      found = observations.find(
        (observation) => observation.observationId === observationId,
      );
      if (found !== undefined) {
        goalId = each;
        break;
      }
    }
    if (found === undefined) return undefined;
    // Another goal's, read through a link: its questions are that goal's (RV2-N1).
    const linked = goalId !== readerGoalId;
    // The goal's whole frontier, by the briefing's own derivation: a question's state is a
    // join over every observation, link and schedule of the goal, not this one's rows.
    const questions = openQuestionsOf(
      observations,
      yield* store.dimensionsForGoal(goalId),
      yield* store.dimensionLinksForGoal(goalId),
      yield* store.dimensionSchedulesForGoal(goalId),
    );
    const connections = yield* observationConnectionLines(
      store,
      found.provenance.targetId,
      found.observationId,
    );
    return {
      ...(connections.length === 0 ? {} : { connections }),
      goal_id: goalId,
      observation_id: found.observationId,
      intent_id: found.provenance.intentId,
      attempt_id: found.provenance.attemptId,
      sequence: found.sequence,
      outcome: found.outcome,
      ...(found.inconclusiveReason === undefined
        ? {}
        : { inconclusive_reason: found.inconclusiveReason }),
      record: [
        ...observationRecord(found),
        ...raisedDimensionLines(
          found.observationId,
          questions,
          linked ? goalId : undefined,
        ),
      ].join("\n"),
      untested_dimensions: questions
        .filter((question) => question.raisedBy.observationId === observationId)
        .map((question) => {
          const { address, ...rest } = questionWire(question);
          return linked ? rest : { address, ...rest };
        }),
      ...evidenceLines(found),
    };
  });

/** The refusal for an id that is not one of the goal's observations. */
export const unknownObservation = (observationId: string, goalId: string) =>
  new PlannerToolRefused({
    reason: "invalid",
    detail: unreadableObservationDetail(
      observationId,
      `goal ${goalId}`,
      "The briefing and list_observations name every observation this goal reads.",
    ),
    duplicate_of: null,
  });

export const ListOpenQuestionsArgs = Schema.Struct({
  after: optionalNone(Schema.String, {
    description:
      "For the next page: the cursor the page before answered — the last address it listed. Omit it (or null) for the first page.",
  }),
  limit: optionalCount(
    `How many questions a page holds at most, 1 to ${String(LIST_PAGE_MAX)}. Omit it (or null) for ${String(LIST_PAGE_DEFAULT)}. A page also stops early rather than grow past what you can read in one piece.`,
  ),
});

export const ListOpenQuestionsOutcome = Schema.Struct({
  goal_id: Schema.String,
  graph_sequence: Schema.Int,
  questions: Schema.Array(PlannerQuestionWire),
  ...PAGE_FIELDS,
});

/** The paging paragraph both `list_open_questions` describe (ST4b, item 1). */
export const LIST_OPEN_QUESTIONS_PAGING = [
  ...listPagingLines("question"),
  "Oldest first is the order the questions were raised, so one raised while you page",
  "comes on a later page.",
];

export const ListOpenQuestions = Tool.make("list_open_questions", {
  description: [
    "The untested-dimension frontier of the goal you are planning: every question an",
    "observation left open, de-duplicated across the goal's intents, with its exact",
    "address and its current state.",
    "",
    "  uninvestigated        — nobody has looked at it.",
    "  scheduled             — an intent declares it and work may still be out.",
    "  addressedInconclusive — an observation named this address and could not decide.",
    "  addressedWithEvidence — an observation named this address and decided it.",
    "",
    "status 'uninvestigated' with a non-empty scheduled_by_intent_ids means somebody",
    "tried and the question came back open, which is NOT the same fact as nobody",
    "having looked. work_still_out is what tells you whether to wait rather than to",
    "schedule again — a 'scheduled' question with work_still_out false is a question",
    "whose attempts are all finished without answering it.",
    "",
    "This is where create_exploration_intent's addresses_dimension values come from.",
    "",
    ...LIST_OPEN_QUESTIONS_PAGING,
  ].join("\n"),
  parameters: ListOpenQuestionsArgs,
  success: ListOpenQuestionsOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** One worker the main agent may name in `create_exploration_intent`: its name and description (slice F). */
export const PlannerWorkerDefinitionWire = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
});

export const ListHarnessesOutcome = Schema.Struct({
  harnesses: Schema.Array(PlannerHarnessWire),
  /**
   * The workers an intent may run as: every worker of the target's loaded agent
   * definitions, by name (goal port slice F).
   */
  worker_definitions: Schema.Array(PlannerWorkerDefinitionWire),
});

export const ListHarnesses = Tool.make("list_harnesses", {
  description: [
    "Which agent harnesses this server can run a worker on, and which models each",
    "offers. Read it before you put suggested_instance_id or suggested_model on an",
    "intent, so a suggestion names something that exists.",
    "",
    "Unusable instances are listed with the reason they gave, rather than hidden: an",
    "instance that is down today may be up when the intent is run, and a suggestion",
    "that cannot be honoured is replaced by the server's default and said so.",
    "",
    "There are no credentials, keys or tokens in this answer and there is no tool",
    "here that would give you one. An empty list means this server configures no",
    "harness at all; intents are still worth adding, and whoever runs them will",
    "choose.",
    "",
    "worker_definitions lists this target's workers by name (id), each with its",
    "description: what create_exploration_intent's worker_definition may name. Pick the one whose",
    "description fits the kind of test the intent needs.",
  ].join("\n"),
  parameters: Tool.EmptyParams,
  success: ListHarnessesOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * The round's whole tool surface.
 *
 * A planner round's session is offered exactly these. `record_observation` is not here
 * and is not reachable: it is on the worker endpoint, which refuses a round credential at
 * the door.
 */
// Built from the role list in `@bit/prompts` (`mcp/roleToolkit.ts`): its names, its order.
/* ── close_draft ─────────────────────────────────────────────────────────────── */

export const CloseDraftArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused.",
  }),
  draft_id: Schema.NonEmptyString.annotate({
    description: "The draft to close, from read_drafts.",
  }),
  attempt_ids: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "The attempts already in the graph that answer it. At least one, all under this goal.",
  }),
  conditions: Schema.NonEmptyString.annotate({
    description:
      "The conditions those attempts tested under, e.g. 'customer and partner accounts, lab, read-only'.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description: `Why those attempts answer this draft's question, in a sentence or two: name the attempts and the exact conditions they tested, and what the closure does not cover. At least four words and at most ${String(CLOSURE_REASON_LINE_MAX)} characters; a generic reason ('not promising', 'covered') is refused.`,
  }),
});

export const CloseDraftOutcome = Schema.Struct({
  intent_id: Schema.String,
  draft_id: Schema.String,
  replayed: Schema.Boolean,
});

export const CloseDraft = Tool.make("close_draft", {
  description: [
    "Close a draft instead of promoting it, when attempts already in the graph answer",
    "it. The draft is recorded as an intent 'closed by planner', credited to you, citing",
    "those attempts and the conditions they tested. It is NOT run and is NOT a test",
    "result: it says the existing attempts already speak to it, and the operator can",
    "reopen it. A draft is either promoted or closed, at most once. Closing does not",
    "spend the round's intent limit.",
    "",
    "The reason is read by every later round as closing THIS draft's question only, for",
    "that reason. Say why the cited attempts answer this question under the conditions",
    "they tested, and name what the closure does not cover (other actors, endpoints,",
    "conditions). A reason under four words is refused as invalid.",
    // Claude Code lists a plugin skill by name only once the operator's own skills fill its
    // listing budget, so the skill's "use before close_draft" description may never reach
    // the agent; this line does (thin briefing C concern 1, operator 2026-11-27).
    CLOSING_A_DRAFT_SKILL_HINT,
    READ_BEFORE_CITE_RULE,
  ].join("\n"),
  parameters: CloseDraftArgs,
  success: CloseDraftOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── set_intent_order, withdraw_intent (round intentorder) ───────────────────── */

export const SetIntentOrderArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused.",
  }),
  intent_ids: Schema.Array(Schema.NonEmptyString).annotate({
    description:
      "The intents in the order they should start, the next one first. The whole list each time: it replaces the last one. Empty clears it.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description: `Why this order, once for the list, in a sentence or two. At most ${String(ORDER_REASON_MAX)} characters. The operator reads it.`,
  }),
});

export const SetIntentOrderOutcome = Schema.Struct({
  goal_id: Schema.String,
  /** Every waiting intent in the order they start now, those you did not list included. */
  run_order: Schema.Array(
    Schema.Struct({
      intent_id: Schema.String,
      runs_next: Schema.Int,
      /** False: not in your list, so it starts after the listed ones, oldest first. */
      listed: Schema.Boolean,
    }),
  ),
  /** Listed ones that are proposed: each takes its place once the operator approves it. */
  awaiting_approval: Schema.Array(Schema.String),
  /** Listed ones that no longer wait to start, each with why. Nothing to correct. */
  skipped: Schema.Array(
    Schema.Struct({ intent_id: Schema.String, why: Schema.String }),
  ),
  replayed: Schema.Boolean,
});

export const SetIntentOrder = Tool.make("set_intent_order", {
  description: [
    "Set the order this goal's waiting intents start in. bit starts the next one by itself",
    "as soon as there is room, by the order saved last; it never waits for a round.",
    "",
    "Give the ids in order, the next one first. The list is saved whole and replaces the",
    "last one, whichever round set that; an empty list clears it. Intents you do not list",
    "start after the listed ones, oldest first. Work that was running when the goal was",
    "paused is resumed before any of them.",
    "",
    "Only intents of this goal that wait to start, or are proposed: a proposed one takes its",
    "place once the operator approves it. An id that is no intent of this goal, or listed",
    "twice, refuses the whole list and the last order stands. One that started or ended",
    "meanwhile is skipped and named in the answer: nothing to correct.",
    "",
    "The answer is the order as it now stands. This starts and stops nothing.",
  ].join("\n"),
  parameters: SetIntentOrderArgs,
  success: SetIntentOrderOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const WithdrawIntentArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused.",
  }),
  intent_id: Schema.NonEmptyString.annotate({
    description:
      "The open intent to withdraw: one of this goal's that has not started.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description: `What answered it or made it pointless, in a sentence or two, and what the withdrawal does not cover. At least four words and at most ${String(CLOSURE_REASON_LINE_MAX)} characters; a generic reason ('not promising', 'covered') is refused.`,
  }),
  attempt_ids: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description:
      "The attempts whose results it rests on, all under this goal, each read this round. Omit for none.",
  }),
});

export const WithdrawIntentOutcome = Schema.Struct({
  intent_id: Schema.String,
  /** Always `closed_by_planner`. */
  status: IntentStatus,
  replayed: Schema.Boolean,
});

export const WithdrawIntent = Tool.make("withdraw_intent", {
  description: [
    "Withdraw an open intent that has not started, when a result has answered it or made it",
    "pointless. It becomes 'closed by planner' with your reason: it does not run, that is",
    "not a test result, and the operator can reopen it. Not for an intent that is only less",
    "interesting than another: put that one last with set_intent_order.",
    "",
    "Refused, saying what to do instead: an intent that runs or already ended, a proposed",
    "one, one its workers left for the operator or a triage to decide, and one the operator",
    "added, approved or reopened. The question it took on is open again for another intent.",
    "Withdrawing gives none of this round's limit back.",
    READ_BEFORE_CITE_RULE,
  ].join("\n"),
  parameters: WithdrawIntentArgs,
  success: WithdrawIntentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── read_drafts ─────────────────────────────────────────────────────────────── */

export const DraftWire = Schema.Struct({
  draft_id: Schema.String,
  stage: Schema.Int,
  thesis: Schema.String,
  conditions: Schema.String,
  requests: Schema.String,
  why_new: Schema.String,
  /**
   * Saved as a side-quest (findings loop F8b fix 1): why it is outside the goal's objective.
   * Absent otherwise. Promoting it, or proposing it with propose_intent and its
   * from_draft_id, proposes it to the operator once (F8b fix 2).
   */
  side_quest_why: Schema.optionalKey(Schema.String),
  suggestions: Schema.Array(
    Schema.Struct({ stage: Schema.Int, text: Schema.String }),
  ),
  /** The intent it was promoted to or closed as, or null. */
  intent_id: Schema.NullOr(Schema.String),
});

export const ReadDraftsOutcome = Schema.Struct({
  round_id: Schema.String,
  stages: Schema.Array(
    Schema.Struct({
      stage: Schema.Int,
      kind: Schema.String,
      definition_id: Schema.String,
      status: Schema.String,
      model: Schema.NullOr(Schema.String),
    }),
  ),
  drafts: Schema.Array(DraftWire),
});

export const ReadDrafts = Tool.make("read_drafts", {
  description: [
    "This round's drafts, live: every draft each stage has saved so far, in chain order,",
    "with its id, the suggestions later stages appended to it, and — once the main agent",
    "acted on it — the intent it became. Also lists the round's stages: which ran, which",
    "were skipped, and on what model.",
  ].join("\n"),
  parameters: Tool.EmptyParams,
  success: ReadDraftsOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── ask_operator (goal-loop slice 4b) ──────────────────────────────────────── */

export const ASK_OPERATOR_DESCRIPTION = [
  "Ask the operator one question. It is shown on the goal's Overview with the answers",
  "you suggest; the operator answers it in the goal chat, and later rounds read the",
  "answer in their briefing as settled.",
  "",
  "ASK SPARINGLY: at most two questions in a round, and only when the answer would",
  "change what you promote and nothing in the record can settle it. A question HOLDS",
  "NOTHING BACK — not this round, not any intent. Carry on: promote what the record",
  "supports and record your disposition as usual. You will not see the answer in this",
  "round.",
  "",
  'Do not ask what the briefing\'s "Questions to the operator" lists: an answered one',
  "is settled and an open one is already waiting. A question that repeats one of them",
  "is refused with reason 'duplicate_question', naming it.",
  "",
  "Never ask for leave to test a service or files that are reached only through an in-scope",
  "asset: your scope block says what may be done there, and that is the operator's answer.",
  "",
  "suggested_answers are short options the operator can pick (two or three is best).",
  "why says what the answer changes. intent_ids names intents of this goal it concerns,",
  "if any. operation_id is yours: reuse it to retry safely.",
].join("\n");

export const AskOperatorArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused as a conflict.",
  }),
  question: Schema.NonEmptyString.annotate({
    description:
      "The question, in one or two sentences the operator can answer.",
  }),
  // Null and absent are both accepted, and the JSON schema names null once (slice 4b
  // nits); the handler sees absent for either (optional nulls, 2026-11-27).
  suggested_answers: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description: "Short answers the operator can pick, in order. May be empty.",
  }),
  intent_ids: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description: "Intents of this goal the question concerns. May be empty.",
  }),
  why: Schema.NonEmptyString.annotate({
    description: "What the answer would change, in a sentence.",
  }),
});

export const AskOperatorOutcome = Schema.Struct({
  question_id: Schema.String,
  /** Its place among the goal's questions, from 1. */
  number: Schema.Int,
  replayed: Schema.Boolean,
  /** How many questions this round has asked, this one included. */
  asked_this_round: Schema.Int,
  /** How many more it may ask. */
  questions_remaining: Schema.Int,
});

export const AskOperator = Tool.make("ask_operator", {
  description: ASK_OPERATOR_DESCRIPTION,
  parameters: AskOperatorArgs,
  success: AskOperatorOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── decide_waiting (round yolo1) ───────────────────────────────────────────── */

export const DECIDE_WAITING_DESCRIPTION = [
  'Decide one item of "WAITING FOR YOUR DECISION" in your briefing. This goal is in YOLO',
  "mode: nobody else answers it. What you decide is carried out at once, as if the",
  "operator had done it, and the operator reads it later with your reason.",
  "",
  "Each item names the decisions it takes:",
  "  a proposed intent or side-quest — run: it is approved for a worker.",
  "                                    decline: it is rejected and never runs.",
  "  a planner question              — answer: your answer settles it, in answer.",
  "                                    decline: it is put away without an answer.",
  "  an intent whose worker stopped  — resume: a worker goes on from where it stopped.",
  "                                    withdraw: it is given up.",
  "",
  "Decide every item before you end the round: record_round_disposition is refused",
  "while one is left. When you cannot tell, decline or withdraw it and say why.",
  "operation_id is yours: reuse it to retry safely.",
].join("\n");

export const DecideWaitingArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused as a conflict.",
  }),
  item_id: Schema.NonEmptyString.annotate({
    description: "The item, by the item_id your briefing lists it under.",
  }),
  decision: PlannerDecision.annotate({
    description:
      "run or decline for a proposed intent or side-quest; answer or decline for a planner question; resume or withdraw for an intent whose worker stopped.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description:
      "Why, in one or two sentences the operator reads later, and what you assumed.",
  }),
  answer: optionalNone(Schema.String, {
    description:
      "Only with decision answer: the answer every later round takes as settled. Left out otherwise.",
  }),
});

export const DecideWaitingOutcome = Schema.Struct({
  item_id: Schema.String,
  decision: PlannerDecision,
  /** What it did, in a sentence. */
  note: Schema.String,
  /** The items of the briefing's list still to decide, by id. */
  still_waiting: Schema.Array(Schema.String),
  replayed: Schema.Boolean,
});

export const DecideWaiting = Tool.make("decide_waiting", {
  description: DECIDE_WAITING_DESCRIPTION,
  parameters: DecideWaitingArgs,
  success: DecideWaitingOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

const DECIDED_NOTES: Readonly<Record<PlannerDecision, string>> = {
  run: "Approved. A worker starts it when there is room; with Plan automatically off, when the operator presses Run.",
  decline: "Declined. It does not come back to you.",
  answer:
    "Answered: this round and every later one take your answer as settled.",
  resume: "Resumed: a worker goes on with it as soon as there is room.",
  withdraw: "Withdrawn: no worker goes on with it.",
};

/* ── update_finding (findings loop F6a) ─────────────────────────────────────── */

export const UpdateFindingArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused as a conflict.",
  }),
  finding_id: Schema.NonEmptyString.annotate({
    description: "The finding, by its id: F-1, F-2 …",
  }),
  base_revision: Schema.Int.annotate({
    description:
      "The revision you read and are changing: read_finding's current_revision. Refused when the finding has moved past it.",
  }),
  claim: optionalNone(Schema.String, {
    description:
      "The claim, rewritten whole. Omit it (or null) to keep the current one.",
  }),
  impact: optionalNone(Schema.String, {
    description:
      "What the issue lets an attacker do, rewritten whole. Omit it (or null) to keep the current one.",
  }),
  limitations: optionalNone(Schema.String, {
    description:
      "What limits the finding — where it does not hold, what it needs — rewritten whole. Omit it (or null) to keep the current one.",
  }),
  observation_ids: optionalNone(Schema.Array(Schema.String), {
    description:
      "The observations it rests on, by id, the whole list: it replaces the current one and may not be empty. Omit it (or null) to keep the current list.",
  }),
  evidence_ids: optionalNone(Schema.Array(Schema.String), {
    description:
      "The proxy requests it rests on, by the Caido ids observations cite, the whole list: it replaces the current one and may not be empty. Omit it (or null) to keep the current list.",
  }),
  what_changed: Schema.NonEmptyString.annotate({
    description:
      "One line on what this revision changes and why, naming the observation that showed it.",
  }),
});

export const UpdateFindingOutcome = Schema.Struct({
  finding_id: Schema.String,
  /** The finding's revision after the call. */
  revision: Schema.Int,
  /** False: nothing differed from the base revision, and no revision was made. */
  changed: Schema.Boolean,
  /** This answer is the stored one, for a retried operation_id. */
  replayed: Schema.Boolean,
  /** One line on what happened. */
  note: Schema.String,
});

export const UPDATE_FINDING_DESCRIPTION = [
  "Qualify a finding of this target: write a new revision of its claim, impact,",
  "limitations, or the observations and proxy requests it rests on. Use it when an",
  "observation changes what a finding claims or where it stops holding.",
  "",
  "Read it first: base_revision is read_finding's current_revision, and a call whose",
  "base is no longer current is refused, naming the current revision — read the",
  "finding again and send the change against it. Name only what changes; an omitted",
  "field is kept. A call that changes nothing makes no revision. Ids must be",
  "observations and requests recorded on this target. A finding the operator",
  "withdrew is not updated.",
].join("\n");

export const UpdateFinding = Tool.make("update_finding", {
  description: UPDATE_FINDING_DESCRIPTION,
  parameters: UpdateFindingArgs,
  success: UpdateFindingOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── resolve_planner_note (goal-loop slice 4b) ───────────────────────────────── */

export const RESOLVE_NOTE_DESCRIPTION = [
  "Resolve one note the operator sent the planner. Every note your briefing lists under",
  '"Notes from the operator" must be resolved before record_round_disposition is',
  "accepted.",
  "",
  "  adopted  — the note became intents of this goal: name them in intent_ids (ones you",
  "             promoted this round with create_exploration_intent, or ones already under the goal).",
  "             reason may say how, briefly.",
  "  declined — no intent carries it: reason says why, in words the operator reads on",
  "             the goal's Overview. A real reason is a legitimate answer.",
  "",
  "Only this round's notes can be resolved: a note sent after the round started waits",
  "for the next round (reason 'note_not_in_round'), and a note is resolved once",
  "('note_resolved'). operation_id is yours: reuse it to retry safely.",
  "",
  "In a round whose butler did not finish no note is resolved: the call is refused",
  "(reason 'butler_unfinished'), every note of the round waits for the next round's",
  "butler, and record_round_disposition is not refused over them.",
].join("\n");

export const ResolveNoteArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays; the same id with different arguments is refused as a conflict.",
  }),
  note_id: Schema.NonEmptyString.annotate({
    description: "The note's id, as your briefing lists it (note_id: …).",
  }),
  outcome: Schema.Literals(["adopted", "declined"]).annotate({
    description: "adopted (name the intents) or declined (say why).",
  }),
  reason: Schema.String.annotate({
    description:
      "Why. Required for declined; for adopted, how the note was taken up.",
  }),
  intent_ids: optionalNone(Schema.Array(Schema.NonEmptyString), {
    description:
      "For adopted: the intents of this goal the note became, at least one.",
  }),
});

export const ResolveNoteOutcome = Schema.Struct({
  note_id: Schema.String,
  /** "Note #3". */
  number: Schema.Int,
  outcome: Schema.Literals(["adopted", "declined"]),
  replayed: Schema.Boolean,
  /** This round's notes still to resolve, by number. Empty: the disposition is unblocked. */
  unresolved_notes: Schema.Array(Schema.Int),
});

export const ResolvePlannerNote = Tool.make("resolve_planner_note", {
  description: RESOLVE_NOTE_DESCRIPTION,
  parameters: ResolveNoteArgs,
  success: ResolveNoteOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── steer_attempt (goal-loop slice 5a, decision 4) ────────────────────────────
 * Defined here, where it was the main agent's, and served by the butler's endpoint alone
 * since surface tree ST3b-1 (`butlerTools.ts`): the main agent neither steers nor stops.
 */

export const STEER_ATTEMPT_DESCRIPTION = [
  "Steer one running worker attempt of this goal: a short, concrete message it takes",
  'into the work it has left. The briefing\'s "Running now" lists the attempts you can',
  "steer, with what each has done so far; read_attempt reads one in detail.",
  "",
  "Steer sparingly. A worker on course needs nothing from you; one that is not worth",
  "carrying on is stopped with stop_attempt instead.",
  "",
  "One steer per attempt per round: a second is refused with reason 'already_steered'.",
  "An attempt of another goal is refused 'other_goal', one that is not running",
  "'not_running'. If the harness does not take the message it is refused",
  "'not_delivered' and nothing is recorded. operation_id is yours: reuse it to retry",
  "safely; a retry of a delivered steer answers it again with replayed: true.",
].join("\n");

/** A steer_attempt call this server declined. Nothing was delivered or recorded. */
export class SteerAttemptRefused extends Schema.TaggedError<SteerAttemptRefused>()(
  "SteerAttemptRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "unknown_attempt",
      "other_goal",
      "not_running",
      "already_steered",
      "not_delivered",
      // Its session has not read its task's current revision (goal port slice F).
      "task_unread",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const SteerAttemptArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. A retry with the same id is not delivered twice.",
  }),
  attempt_id: Schema.NonEmptyString.annotate({
    description: "The running attempt, as the briefing's Running now names it.",
  }),
  message: Schema.NonEmptyString.annotate({
    description:
      "What the worker should take into account, in a few sentences.",
  }),
});

export const SteerAttemptOutcome = Schema.Struct({
  attempt_id: Schema.String,
  intent_id: Schema.String,
  /** The harness took it. A recorded steer was taken, so a replay says true as well. */
  delivered: Schema.Boolean,
  delivered_at: Schema.String,
  /**
   * This answer is the stored one, for a retried operation_id (fix 2 nit): nothing was sent
   * again. Absent on the call that delivered it.
   */
  replayed: Schema.optional(Schema.Boolean),
});

export const SteerAttempt = Tool.make("steer_attempt", {
  description: STEER_ATTEMPT_DESCRIPTION,
  parameters: SteerAttemptArgs,
  success: SteerAttemptOutcome,
  failure: SteerAttemptRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── stop_attempt (goal-loop slice 6c, decision 4) ───────────────────────────── */

/** The most a stop's reason may hold: two words, with room for a long one. */
export const STOP_REASON_MAX_CHARS = 40;

export const STOP_ATTEMPT_DESCRIPTION = [
  "Stop one running worker attempt of this goal that is not worth carrying on: it is",
  "testing outside its intent or the scope, the premise it is verifying is already",
  "disproven, or it is looping over what is already recorded. Steer a worker that can",
  "still get there instead; stop sparingly — its work in progress is lost.",
  "",
  'reason is two words, shown in the attempt table ("Out of scope", "Premise disproven",',
  '"Looping"). message is the full text for the worker: why it is stopped, and what the',
  "next worker on the intent should know. bit delivers the message first, then stops the",
  "attempt; the intent's chain moves on to its next worker with your message as its",
  "handoff note, or completes when it was the last.",
  "",
  "One stop per attempt per round. An attempt of another goal is refused 'other_goal',",
  "one that is not running (or is finishing) 'not_running', one already stopped",
  "'already_stopped'. operation_id is yours: reuse it to retry safely; a retry of a stop",
  "that was made answers it again with replayed: true.",
].join("\n");

/** A stop_attempt call this server declined. Nothing was sent or stopped. */
export class StopAttemptRefused extends Schema.TaggedError<StopAttemptRefused>()(
  "StopAttemptRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "unknown_attempt",
      "other_goal",
      "not_running",
      "already_stopped",
      "invalid_reason",
      "not_recorded",
      "task_unread",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const StopAttemptArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. A retry with the same id does not stop twice.",
  }),
  attempt_id: Schema.NonEmptyString.annotate({
    description: "The running attempt, as the briefing's Running now names it.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description:
      'Two words for the attempt table: "Out of scope", "Premise disproven", "Looping".',
  }),
  message: Schema.NonEmptyString.annotate({
    description:
      "The full text for the worker: why it is stopped, and what the next worker should know.",
  }),
});

export const StopAttemptOutcome = Schema.Struct({
  attempt_id: Schema.String,
  intent_id: Schema.String,
  stopped_at: Schema.String,
  /** Whether the worker's harness took the stop message before the stop. */
  message_delivered: Schema.Boolean,
  /** What the attempt settled as, once seen: `interrupted`; null if not yet known. */
  status: Schema.NullOr(Schema.String),
  /** This answer is the stored one, for a retried operation_id: nothing was stopped again. */
  replayed: Schema.optional(Schema.Boolean),
});

export const StopAttempt = Tool.make("stop_attempt", {
  description: STOP_ATTEMPT_DESCRIPTION,
  parameters: StopAttemptArgs,
  success: StopAttemptOutcome,
  failure: StopAttemptRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** A stop's reason as it is stored: one line, at most two words' worth (refused past it). */
export const stopReasonProblem = (reason: string): string | undefined => {
  const line = reason.replace(/[\s\u0085\u2028\u2029]+/gu, " ").trim();
  if (line === "") return "the reason is empty";
  if (line.length > STOP_REASON_MAX_CHARS)
    return `the reason is ${String(line.length)} characters; give two words (at most ${String(STOP_REASON_MAX_CHARS)} characters) and put the rest in the message`;
  if (line.split(" ").length > 3)
    return `the reason is ${String(line.split(" ").length)} words; give two words ("Out of scope", "Premise disproven", "Looping") and put the rest in the message`;
  return undefined;
};

/** The main agent's tools, by name: its toolkit, and the fallback main agent's beside it. */
export const PLANNER_TOOLS = {
  read_task: ReadTask,
  create_exploration_intent: CreateExplorationIntent,
  create_finding_intent: CreateFindingIntent,
  create_fact_check_intent: CreateFactCheckIntent,
  // A side-quest for the operator (findings loop F8b).
  propose_intent: ProposeIntent,
  close_draft: CloseDraft,
  // What starts next, and taking back what need not start (round intentorder).
  set_intent_order: SetIntentOrder,
  withdraw_intent: WithdrawIntent,
  read_drafts: ReadDrafts,
  record_round_disposition: RecordRoundDisposition,
  pause_goal: PauseGoal,
  resolve_planner_note: ResolvePlannerNote,
  ask_operator: AskOperator,
  // Only in YOLO mode (round yolo1): the endpoint lists it to no other round.
  decide_waiting: DecideWaiting,
  list_intents: PlannerListIntents,
  read_intent: ReadIntent,
  list_observations: ListObservations,
  read_observation: PlannerReadObservation,
  // The surface tree (surface tree ST2): its skeleton on demand — the briefing prints only
  // the part this goal has something on (ST2 review 1, L1) — and what the goal recorded
  // on a node and on its ancestors, the reads an intent's nodes wait for.
  read_surface: ReadSurface,
  // The approved constraints by node (surface tree ST3b-2).
  read_constraints: ReadConstraints,
  read_facts: ReadFacts,
  // The target's findings (findings loop F6a): read, and qualified by the main agent alone.
  list_findings: ListFindings,
  read_finding: ReadFinding,
  update_finding: UpdateFinding,
  read_node_observations: PlannerReadNodeObservations,
  read_ancestor_observations: PlannerReadAncestorObservations,
  list_open_questions: ListOpenQuestions,
  list_harnesses: ListHarnesses,
  // No steer_attempt and no stop_attempt (surface tree ST3b-1): they are the butler's
  // alone (`butlerTools.ts`), which runs before the chain.
  read_attempt: PlannerReadAttempt,
};

export const PlannerToolkit = roleToolkit("main", PLANNER_TOOLS);

/* ── Handlers ────────────────────────────────────────────────────────────────── */

/**
 * The caller, narrowed to a planner round.
 *
 * The endpoint's auth middleware already refuses a credential of another kind with a
 * `401`, so this is unreachable through the transport. It is here because the middleware
 * is a different file: a handler that read `caller.goalId` off the union would compile
 * only because the union happens to have it on two members, and this makes the
 * requirement local and explicit.
 */
/** A planner stage of either kind: the main agent's round credential, or a challenger's. */
export const planningCaller = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  if (caller._tag !== "round" && caller._tag !== "challenger") {
    return yield* refused(
      "unauthorized",
      "these are a planner stage's tools and this credential is not a planner stage's; nothing was read or recorded",
    );
  }
  return caller;
});

/** What read_drafts answers, for either kind of stage. */
export const readDraftsOf = (
  store: ObservationStore["Service"],
  roundId: string,
) =>
  Effect.gen(function* () {
    // The chain's stages: the round's butler stage (surface tree ST3b-1) leaves no draft
    // and is not one of them.
    const stages = (yield* store.roundStages(roundId)).filter(
      (stage) => stage.kind !== "butler",
    );
    const drafts = yield* store.roundDrafts(roundId);
    return {
      round_id: roundId,
      stages: stages.map((stage) => ({
        stage: stage.stage,
        kind: stage.kind,
        definition_id: stage.definitionId,
        status: stage.status,
        model: stage.ran?.modelId ?? stage.requested.model,
      })),
      drafts: drafts.map((draft) => ({
        draft_id: draft.draftId,
        stage: draft.stage,
        thesis: draft.thesis,
        conditions: draft.conditions,
        requests: draft.requests,
        why_new: draft.whyNew,
        ...(draft.sideQuestWhy === undefined
          ? {}
          : { side_quest_why: draft.sideQuestWhy }),
        suggestions: draft.suggestions.map((suggestion) => ({
          stage: suggestion.stage,
          text: suggestion.text,
        })),
        intent_id: draft.intentId,
      })),
    };
  });

type RoundCaller = Extract<McpInvocation["Service"], { _tag: "round" }>;
type ButlerCaller = Extract<McpInvocation["Service"], { _tag: "butler" }>;

const roundCaller = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  if (caller._tag !== "round") {
    return yield* refused(
      "unauthorized",
      "these are a planner round's tools and this credential is not a planner round's; nothing was read or recorded",
    );
  }
  return caller;
});

/**
 * Turns the store's failures into refusals a planner can act on.
 *
 * One mapper for all six handlers, because the store's vocabulary is the same under each
 * of them. The two interesting lines are the ones that are *not* a flattening:
 * `RoundIntentRefused` keeps its own three reasons and its `duplicateOf`, and a
 * `DatabaseError` becomes `unavailable` with a sentence saying nothing was recorded —
 * because a planner that cannot tell its intent was not stored is a planner that carries
 * on as though it had.
 */
const asRefusal = (error: {
  readonly _tag: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly message?: string;
  readonly duplicateOf?: string | null;
}): PlannerToolRefused => {
  // A tool's own refusal handed through the store (`proposeRoundIntent`'s `whenNew`, F8b).
  if (error instanceof PlannerToolRefused) return error;
  switch (error._tag) {
    case "ChainWriteRefused":
      return refused(
        error.reason === "limit"
          ? "budget_spent"
          : (CHAIN_REASONS.find((reason) => reason === error.reason) ??
              "stale"),
        error.detail ?? error.message ?? "that write was refused",
      );
    case "ChannelWriteRefused":
      return refused(
        CHANNEL_REASONS.find((reason) => reason === error.reason) ?? "invalid",
        error.detail ?? error.message ?? "that write was refused",
      );
    case "YoloWriteRefused":
      return refused(
        YOLO_REASONS.find((reason) => reason === error.reason) ?? "invalid",
        error.detail ?? error.message ?? "that decision was refused",
      );
    case "FindingWriteRefused":
      return refused(
        FINDING_REASONS.find((reason) => reason === error.reason) ?? "invalid",
        error.detail ?? error.message ?? "that update was refused",
      );
    case "GoalCloseRefused":
      return refused(
        error.reason === "no_accepted_finding" ||
          error.reason === "open_work" ||
          error.reason === "unsettled_positive"
          ? error.reason
          : "close_basis",
        error.detail ?? error.message ?? "that close was refused",
      );
    case "GoalPauseRefused":
      return refused(
        error.reason === "unknown_constraint"
          ? "unknown_constraint"
          : "invalid",
        error.detail ?? error.message ?? "that pause was refused",
      );
    case "IntentKindRefused":
      return refused(
        error.reason === "markers" ||
          error.reason === "linked_intents" ||
          error.reason === "statement" ||
          error.reason === "fact"
          ? error.reason
          : "invalid",
        error.detail ?? error.message ?? "that intent was refused",
      );
    case "RoundIntentRefused":
      return new PlannerToolRefused({
        reason:
          error.reason === "budget_spent"
            ? "budget_spent"
            : error.reason === "duplicate"
              ? "duplicate"
              : "goal_ended",
        detail: error.detail ?? error.message ?? "that intent was refused",
        duplicate_of: error.duplicateOf ?? null,
      });
    case "MutationError": {
      const detail = error.detail ?? error.message ?? "that call was refused";
      switch (error.reason) {
        case "conflict":
          return refused("conflict", detail);
        case "unauthorized":
          return refused("unauthorized", detail);
        case "stale":
          return refused("stale", detail);
        default:
          // `invalid` from `addIntent` is the anchoring family and nothing else — see
          // `PlannerToolRefused` on why there is no bare `invalid` to fall through to.
          // Reported as `anchoring` so the planner knows which rule it broke, with the
          // store's own instructive sentence intact.
          return refused("anchoring", detail);
      }
    }
    case "FleetError":
      return refused(
        "unavailable",
        `this goal's target could not be opened, so nothing was recorded: ${error.detail ?? error.message ?? "no detail"}`,
      );
    case "StoredRowError":
      return refused(
        "unavailable",
        `a stored row no longer matches this server's contract, so this call could not be completed: ${error.message ?? "no detail"}`,
      );
    default:
      return refused(
        "unavailable",
        "this target's database could not be reached, so nothing was read or recorded",
      );
  }
};

/** Whatever the store said, for a log line, without narrowing its union by hand. */
const storeDetail = (error: { readonly _tag: string }): string => {
  const described = error as {
    readonly detail?: unknown;
    readonly message?: unknown;
  };
  if (typeof described.detail === "string") return described.detail;
  if (typeof described.message === "string") return described.message;
  return "no detail";
};

/**
 * Borrows the caller's own target store for the length of one tool call, and turns
 * whatever the store refused with into a refusal the planner reads.
 *
 * **Only `Effect.catch`, and no `catchCause`.** A typed failure is the store's answer and
 * is mapped by {@link asRefusal}; a *defect* is a bug here and is left to propagate, where
 * `effect/ai`'s own `internalToolError` logs it and answers with a scrubbed message.
 * Catching the cause instead — which this did in its first draft — turned every typed
 * refusal into `unavailable`, so a budget refusal and an unopenable database read the same
 * to a planner. The tests caught it; the lesson is that the two channels mean different
 * things and a handler that flattens them is throwing away the distinction the store took
 * care to make.
 *
 * `unavailable` is the one reason that gets a log line, because it is the one that says
 * nothing about what the planner asked for and everything about this server.
 */
export const onCallersStore = <A>(
  stores: TargetStores["Service"],
  targetId: string,
  body: (store: ObservationStore["Service"]) => Effect.Effect<
    A,
    {
      readonly _tag: string;
      readonly reason?: string;
      readonly detail?: string;
      readonly message?: string;
      readonly duplicateOf?: string | null;
    }
  >,
): Effect.Effect<A, PlannerToolRefused> =>
  withTargetStore(stores, targetId, body).pipe(
    Effect.catch((error) => {
      const refusal = asRefusal(error);
      return refusal.reason === "unavailable"
        ? Effect.andThen(
            Effect.logError("a planner tool call could not reach the store", {
              targetId,
              failure: error._tag,
              cause: error,
              detail: storeDetail(error),
            }),
            Effect.fail(refusal),
          )
        : Effect.fail(refusal);
    }),
  );

/**
 * `read_observation`'s body for any role scoped to one goal — a planner stage here, the
 * butler in `butlerTools.ts` — so the read and its refusal are written once.
 */
export const readObservationFor = (
  stores: TargetStores["Service"],
  caller: { readonly targetId: string; readonly goalId: string },
  observationId: string,
) =>
  Effect.gen(function* () {
    const found = yield* onCallersStore(stores, caller.targetId, (store) =>
      readGoalObservation(store, caller.goalId, observationId),
    );
    if (found === undefined)
      return yield* unknownObservation(observationId, caller.goalId);
    return found;
  });

/**
 * `resolve_planner_note`'s body for the two roles that resolve a round's notes: the main
 * agent here and the butler in `butlerTools.ts`. One store write and one answer, so the
 * two cannot drift; what differs between them is the caller check and the tool's words.
 */
export const resolveNoteFor = (
  stores: TargetStores["Service"],
  caller: ChannelRoundWriter,
  input: typeof ResolveNoteArgs.Type,
  by: "main" | "butler",
) =>
  Effect.map(
    onCallersStore(stores, caller.targetId, (store) =>
      store.resolveNote(
        caller,
        {
          operationId: input.operation_id,
          noteId: input.note_id,
          outcome: input.outcome,
          reason: input.reason,
          intentIds: input.intent_ids ?? [],
        },
        by,
      ),
    ),
    (resolved) => ({
      note_id: resolved.noteId,
      number: resolved.number,
      outcome: resolved.outcome,
      replayed: resolved.replayed,
      unresolved_notes: resolved.unresolved.map((note) => note.number),
    }),
  );

/**
 * One intent id per `operation_id`, derived rather than minted.
 *
 * **This is what makes `create_exploration_intent` retry-safe, and minting would have broken it.** The
 * receipt's request hash covers the whole input including the intent id, so a retry that
 * minted a *fresh* id would hash differently and be refused as a `conflict` — exactly the
 * case `operation_id` exists to make safe. Deriving the id from the round's caller scope
 * and the operation id makes the retry byte-identical, so it replays and the planner gets
 * the intent it already created.
 *
 * SHA-256 over `<callerScope>:<operationId>`, hex-truncated to 26 characters so the id has
 * the same width as `identifier.newIntentId`'s. Collision across two different operation
 * ids would need a 104-bit prefix collision; the scope prefix also means two rounds using
 * the same operation id get different intents, which they must.
 *
 * It is **not** a sortable identifier, unlike every other id in this store, and that is
 * the trade: an intent's creation order is `intents.created_at`, which is written in the
 * same transaction. Nothing parses an intent id.
 */
export const derivedIntentId = (
  callerScope: string,
  operationId: string,
): string =>
  `int_${new Bun.CryptoHasher("sha256")
    .update(`${callerScope}:${operationId}`)
    .digest("hex")
    .slice(0, 26)}`;

/** The intents a planner is shown by default: the ones nobody has concluded. */
const LIVE_INTENT_STATUSES: readonly IntentStatus[] = [
  "proposed",
  "open",
  "claimed",
];

/**
 * One open question as a tool answers it.
 *
 * Exported because the **goal agent's** toolkit answers the same question with the same
 * shape (`mcp/goalTools.ts`). Two mappings would be two digests of one graph that could
 * come to disagree about whether a dimension is still open — and the whole reason
 * `openQuestionsOf` is shared rather than reimplemented is that a second derivation is how
 * a tool and a briefing come to disagree. The same argument applies one level up.
 */
export const questionWire = (
  question: OpenQuestion,
): typeof PlannerQuestionWire.Type => ({
  address: question.address,
  dimension: question.dimension,
  ...(question.about === undefined ? {} : { about: question.about }),
  status: question.status,
  raised_by_observation_id: question.raisedBy.observationId,
  addressed_by_observation_ids: question.addressedBy.map(
    (reference) => reference.observationId,
  ),
  scheduled_by_intent_ids: question.scheduledBy.map(
    (schedule) => schedule.intentId,
  ),
  work_still_out: question.scheduledBy.some(
    (schedule) => schedule.attemptsOpen,
  ),
});

/** One observation digest as a tool answers it. Shared for {@link questionWire}'s reason. */
export const observationWire = (
  observation: Observation,
): typeof PlannerObservationWire.Type => ({
  observation_id: observation.observationId,
  sequence: observation.sequence,
  intent_id: observation.provenance.intentId,
  record_format: observation._tag,
  tested_claim: observation.testedClaim,
  outcome: observation.outcome,
  ...(observation.inconclusiveReason === undefined
    ? {}
    : { inconclusive_reason: observation.inconclusiveReason }),
  ...(observation.workerRefused === true
    ? { worker_refused: WORKER_REFUSED_MARK }
    : {}),
  result_line: observation.resultLine,
  interpretation: observation.interpretation,
  limitations: observation.limitations,
  untested_dimensions: dimensionsOf(observation).map((entry) => ({
    address: entry.address,
    dimension: entry.dimension,
  })),
});

/**
 * `list_observations`' answer for any role scoped to one goal (surface tree ST4 fix 1,
 * RV-M1): the goal's observations and those of the goals it reads, at the same level,
 * oldest first — sorted here rather than trusted from the statement, so "oldest first",
 * which is what a reader reads the sequence numbers against, is a property of this read.
 * Each other goal's names its goal; superseding is judged over the reader's set. What a
 * fitted briefing's left-out line points at, so it lists what the briefing cut.
 */
export const listReadableObservations = (
  store: ObservationStore["Service"],
  goalId: string,
  page: { readonly after?: string; readonly limit?: number } = {},
) =>
  Effect.gen(function* () {
    const { readable, entries } = yield* readableIndex(store, goalId);
    const all = [...readable.observations]
      .sort((left, right) => left.sequence - right.sequence)
      .map((observation) => {
        const reader = readerFields(entries, observation.observationId);
        const wire = observationWire(observation);
        return {
          ...wire,
          ...reader,
          // Another goal's dimensions without the address only its planner takes (RV2-N1).
          ...(reader.goal_id === undefined
            ? {}
            : {
                untested_dimensions: wire.untested_dimensions.map(
                  ({ dimension }) => ({ dimension }),
                ),
              }),
        };
      });
    // In pages that each arrive whole (ST4b, item 1), after an observation id (fix 1, RV-L2).
    const listed = pageAfter(
      all,
      (observation) => observation.observation_id,
      page,
      {
        wholeRead: (observation) =>
          `read_observation("${observation.observation_id}") reads it whole.`,
        what: "observation",
        call: (args) => `list_observations(${args})`,
      },
    );
    if (listed === undefined) return undefined;
    const { listed: observations, ...fields } = listed;
    return {
      goal_id: goalId,
      graph_sequence: yield* store.currentSequence,
      observations,
      ...fields,
    };
  });

/** The words that send a reader to an intent cut to fit a page. */
export const intentWholeRead = (intent: { readonly intentId: string }) =>
  `read_intent("${intent.intentId}") reads it whole.`;

/**
 * A `list_intents` answer (ST4b, item 1), the planner stage's and the goal agent's alike
 * (one builder, ST4b review 2): one page of the goal's intents, oldest first; undefined when
 * `after` names no intent of the goal.
 *
 * `finished` false lists the unfinished ones only and counts the rest in `finished_omitted`
 * — a planner's default; `includeFinishedArg` puts `include_finished: true` in the next
 * page's call, which only a planner's read takes. The goal agent's read lists every intent
 * and its entries carry `created_at`. The main agent's and the goal agent's carry the run
 * order (round intentorder). Each tool's success schema keeps its own fields: what
 * the other role's carries is not encoded into its answer.
 */
export const intentList = (
  store: ObservationStore["Service"],
  goalId: string,
  args: { readonly after?: string; readonly limit?: number },
  options: { readonly finished: boolean; readonly includeFinishedArg: boolean },
) =>
  Effect.gen(function* () {
    const all = yield* store.intentsForGoal(goalId);
    const nodes = yield* store.intentNodesForGoal(goalId);
    // The order the waiting ones start in, from the same read dispatch starts them by.
    const { waiting, order } = yield* store.runOrder(goalId);
    const places = new Map(
      waiting.map((intent, at) => [intent.intentId, at + 1] as const),
    );
    const page = pageAfter(all, (intent) => intent.intentId, args, {
      keep: (intent) =>
        options.finished || LIVE_INTENT_STATUSES.includes(intent.status),
      wholeRead: intentWholeRead,
      what: "intent",
      call: (rest) =>
        `list_intents(${options.includeFinishedArg ? "include_finished: true, " : ""}${rest})`,
    });
    if (page === undefined) return undefined;
    const { listed, ...fields } = page;
    return {
      goal_id: goalId,
      ...fields,
      run_order:
        order === undefined
          ? null
          : { round: order.roundNumber, reason: order.reason },
      intents: listed.map((intent) => ({
        intent_id: intent.intentId,
        question: intent.question,
        status: intent.status,
        ...(places.has(intent.intentId)
          ? { runs_next: places.get(intent.intentId) ?? 0 }
          : {}),
        anchored_to: intent.anchoredTo,
        addresses_dimension: intent.addressesDimension,
        attempts: intent.attemptCount,
        created_at: intent.createdAt,
        worker_skills: intent.workerSkills,
        kind: intent.kind,
        nodes: nodes.get(intent.intentId) ?? [],
        // A side-quest and a declined proposal say so (findings loop F8b).
        ...(isSideQuest(intent)
          ? { side_quest_why: intent.promotion?.approvalReason ?? "" }
          : {}),
        ...(isDeclinedProposal(intent)
          ? { declined_reason: intent.rejection?.reason ?? "" }
          : {}),
        ...(intent.refusedWorkers.length === 0
          ? {}
          : {
              no_answer: intent.refusedWorkers
                .map(refusedWorkerWords)
                .join(" "),
            }),
      })),
      finished_omitted: all.length - page.total,
    };
  });

/** A planner stage's `list_intents` page: the unfinished intents unless `finished`. */
export const plannerIntentList = (
  store: ObservationStore["Service"],
  goalId: string,
  finished: boolean,
  args: { readonly after?: string; readonly limit?: number },
) =>
  intentList(store, goalId, args, { finished, includeFinishedArg: finished });

/**
 * `list_open_questions`' answer for any role scoped to one goal (ST4b, item 1): one page of
 * the goal's open questions **oldest first** — by the raising observation, then its
 * position in it — after the address `after`; undefined when `after` is no question of
 * the goal.
 *
 * Oldest first, not the briefing's newest first (ST4b fix 1, RV-M1): a question raised
 * between two pages then comes after the cursor and is listed, as a new observation or
 * intent is. Newest first, it sorted ahead of the cursor and no page listed it.
 *
 * The briefing's own derivation, reused rather than reimplemented: the de-duplication
 * across a goal's intents is a join over these four reads, and a second implementation of
 * it is how a tool and a briefing come to disagree about whether a question is still open.
 * `includedIds` defaults to every observation handed in, which for a goal is all of them.
 */
export const openQuestionList = (
  store: ObservationStore["Service"],
  goalId: string,
  args: { readonly after?: string; readonly limit?: number },
) =>
  Effect.gen(function* () {
    const read = yield* Effect.all({
      observations: store.observationsForGoal(goalId),
      dimensions: store.dimensionsForGoal(goalId),
      links: store.dimensionLinksForGoal(goalId),
      schedules: store.dimensionSchedulesForGoal(goalId),
      sequence: store.currentSequence,
    });
    // A stable sort: the questions of one observation keep their positions.
    const all = [
      ...openQuestionsOf(
        read.observations,
        read.dimensions,
        read.links,
        read.schedules,
      ),
    ]
      .sort((left, right) => left.raisedBy.sequence - right.raisedBy.sequence)
      .map(questionWire);
    const page = pageAfter(all, (question) => question.address, args, {
      wholeRead: (question) =>
        `read_observation("${question.raised_by_observation_id}") reads the observation that raised it.`,
      what: "question",
      call: (rest) => `list_open_questions(${rest})`,
    });
    if (page === undefined) return undefined;
    const { listed, ...fields } = page;
    return {
      goal_id: goalId,
      graph_sequence: read.sequence,
      questions: listed,
      ...fields,
    };
  });

/**
 * The handlers.
 *
 * `TargetStores` and {@link PlannerHarnesses} are yielded once, here, at layer
 * construction — the arrangement `mcp/tools.ts` documents at length and for the same
 * reason: a requirement resolved per request becomes a per-request requirement of the
 * route, and the resolver yielded here shares the reference-counted handles the browser
 * API reads the same target through.
 *
 * Every handler's first two statements are the same and are the boundary: narrow the
 * caller to a round, then borrow *that caller's* target. There is no argument on any tool
 * that reaches either.
 */
/**
 * The three graph reads, for either kind of planner stage: the main agent's endpoint and a
 * challenger's both serve them (goal-loop slice 4a). Each reads the goal the caller's own
 * credential names.
 */
export const graphReads = (stores: TargetStores["Service"]) => ({
  list_intents: Effect.fn("list_intents")(function* (
    input: typeof ListIntentsArgs.Type,
  ) {
    const caller = yield* planningCaller();
    const args = pageArgs(input);
    if ("refusal" in args) return yield* refused("invalid", args.refusal);
    const answer = yield* onCallersStore(stores, caller.targetId, (store) =>
      plannerIntentList(
        store,
        caller.goalId,
        input.include_finished === true,
        args,
      ),
    );
    if (answer === undefined)
      return yield* refused(
        "invalid",
        unknownCursorRefusal("intent", args.after ?? "", caller.goalId),
      );
    return answer;
  }),

  // One intent of the caller's goal in full (findings loop F5): what the briefing folds.
  read_intent: goalReadIntent(stores),

  list_observations: Effect.fn("list_observations")(function* (
    input: typeof ListObservationsArgs.Type,
  ) {
    const caller = yield* planningCaller();
    const args = pageArgs(input);
    if ("refusal" in args) return yield* refused("invalid", args.refusal);
    const answer = yield* onCallersStore(stores, caller.targetId, (store) =>
      listReadableObservations(store, caller.goalId, args),
    );
    if (answer === undefined)
      return yield* refused(
        "invalid",
        unknownCursorRefusal("observation", args.after ?? "", caller.goalId),
      );
    return answer;
  }),

  read_observation: Effect.fn("read_observation")(function* (
    input: typeof ReadObservationArgs.Type,
  ) {
    const caller = yield* planningCaller();
    return yield* readObservationFor(stores, caller, input.observation_id);
  }),

  list_open_questions: Effect.fn("list_open_questions")(function* (
    input: typeof ListOpenQuestionsArgs.Type,
  ) {
    const caller = yield* planningCaller();
    const args = pageArgs(input);
    if ("refusal" in args) return yield* refused("invalid", args.refusal);
    const answer = yield* onCallersStore(stores, caller.targetId, (store) =>
      openQuestionList(store, caller.goalId, args),
    );
    if (answer === undefined)
      return yield* refused(
        "invalid",
        unknownCursorRefusal("question", args.after ?? "", caller.goalId),
      );
    return answer;
  }),
});

/**
 * Refuses a `create_exploration_intent` whose anchors this session has not read this round (thin
 * briefing fix 1, M2), naming them.
 *
 * Only an id that is one of this goal's observations is held to the rule: anything else
 * (an intent id, another goal's observation, a typo) cannot be read with
 * `read_observation` at all, so it goes on to the store, whose anchoring refusal says what
 * the id is and what to do instead.
 */
const refuseUnreadAnchors = (
  stores: TargetStores["Service"],
  reads: RoundReads,
  caller: RoundCaller,
  anchorIds: readonly string[],
) =>
  Effect.gen(function* () {
    const unread = reads.unread(caller, "observation", anchorIds);
    if (unread.length === 0) return;
    // Its own goal's and those of the goals it reads (surface tree ST4).
    const goalObservations = yield* onCallersStore(
      stores,
      caller.targetId,
      (store) => readableObservations(store, caller.goalId),
    );
    const known = new Set(
      goalObservations.observations.map(
        (observation) => observation.observationId,
      ),
    );
    const toRead = unread.filter((id) => known.has(id));
    if (toRead.length === 0) return;
    return yield* refused(
      "unread",
      `Read ${toRead.join(", ")} with read_observation before building on ${toRead.length === 1 ? "it" : "them"}: the briefing line is not the record. Nothing was added.`,
    );
  });

/**
 * Refuses a creation tool whose `nodes` this session has not read this round (surface tree
 * ST2), naming each node, how many of its observations are unread and the exact read to
 * make; and before that, one whose `nodes` do not resolve — a path that is no node, or none
 * where the tree has nodes — with the resolver's own sentence. Nothing is written either way.
 *
 * A node is read when a read returned for it this round — `read_node_observations` on its
 * path, or an ancestor read that returned it as one of the ancestors (the ancestor read of
 * a path is not a read of that path's own node, ST2 review 1, N7) — **and every observation
 * it holds now was among the lines returned** (Follow-ups D, RV-M1). The node's
 * observations are read here as they stand, so a `since` that skipped older ones, a cut
 * read whose `next` was not followed, or an observation recorded on the node since, each
 * leaves it unread. A node with no observation is read by one read.
 *
 * The read named is the one that returns what is missing: `since` is the newest sequence
 * up to which the session has seen every observation on the node, so the oldest unread one
 * comes first; without `since` when the node was never read or its oldest is unread.
 */
const refuseUnreadNodes = (
  stores: TargetStores["Service"],
  reads: RoundReads,
  caller: RoundCaller,
  nodes: readonly string[],
) =>
  Effect.gen(function* () {
    const named = yield* withTargetStore(stores, caller.targetId, (store) =>
      store.resolveSurfaceNodes(caller.targetId, nodes),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "SurfaceRefused"
          ? refused(
              error.reason === "unknown_path" ? "unknown_node" : "invalid",
              `${error.detail} Nothing was added.`,
            )
          : asRefusal(error),
      ),
    );
    const unique = [
      ...new Map(named.map((node) => [node.nodeId, node])).values(),
    ];
    const held = yield* onCallersStore(stores, caller.targetId, (store) =>
      Effect.forEach(unique, (node) =>
        Effect.map(
          store.nodeObservations({
            goalId: caller.goalId,
            path: node.path,
            ancestors: false,
          }),
          (found) => ({
            path: node.path,
            touched: reads.unread(caller, "node", [node.nodeId]).length === 0,
            // Each observation once, oldest first, as the node read returns them.
            rows: [
              ...new Map(
                found.rows.map((row) => [row.observationId, row]),
              ).values(),
            ].sort((a, b) => a.sequence - b.sequence),
          }),
        ),
      ),
    );
    const missing = held.flatMap((node) => {
      const ids = node.rows.map((row) => row.observationId);
      const notLine = new Set(reads.unread(caller, "line", ids));
      const unseen = new Set(
        reads
          .unread(caller, "observation", ids)
          .filter((id) => notLine.has(id)),
      );
      if (node.touched && unseen.size === 0) return [];
      const firstUnseen = node.rows.findIndex((row) =>
        unseen.has(row.observationId),
      );
      const since = !node.touched
        ? undefined
        : firstUnseen <= 0
          ? undefined
          : node.rows[firstUnseen - 1]?.sequence;
      const call = `read_node_observations(path: ${JSON.stringify(node.path)}${since === undefined ? "" : `, since: ${String(since)}`})`;
      const count = node.rows.length;
      // More than one page to read: say to follow next.
      const pages =
        node.rows.filter((row) => since === undefined || row.sequence > since)
          .length > NODE_READ_MAX;
      return [
        `${node.path}: ${
          node.touched
            ? `${String(unseen.size)} of its ${String(count)} observation${count === 1 ? "" : "s"} ${unseen.size === 1 ? "is" : "are"} unread`
            : `not read in this round (it holds ${String(count)} observation${count === 1 ? "" : "s"})`
        }; call ${call}${pages ? " and follow its next until it is null" : ""}.`,
      ];
    });
    if (missing.length === 0) return;
    return yield* refused(
      "unread",
      `Read what ${missing.length === 1 ? "this node holds" : "these nodes hold"} first, then send this call again. ${missing.join(" ")} A node counts once every observation on it was returned to you in this round: a read whose since skipped older ones, or a page whose next you did not follow, leaves some unread. read_ancestor_observations reads what is above a path, not the node it names, so it does not count for that node. An intent is planned from what its nodes already hold. Nothing was added.`,
    );
  });

/**
 * Refuses a `close_draft` or a `withdraw_intent` citing attempts this session has not read
 * this round (thin briefing fix 1, M2), naming them. As for anchors, only this goal's attempts are held to
 * it; any other id goes on to the store's citation refusal.
 */
const refuseUnreadCitations = (
  stores: TargetStores["Service"],
  reads: RoundReads,
  caller: RoundCaller,
  attemptIds: readonly string[],
) =>
  Effect.gen(function* () {
    const unread = reads.unread(caller, "attempt", attemptIds);
    if (unread.length === 0) return;
    const toRead = yield* onCallersStore(stores, caller.targetId, (store) =>
      Effect.filter(unread, (attemptId) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(attemptId, caller.targetId);
          if (row === undefined) return false;
          const intent = yield* store.intent(row.intent_id);
          return intent?.goalId === caller.goalId;
        }),
      ),
    );
    if (toRead.length === 0) return;
    return yield* refused(
      "unread",
      `Read ${toRead.join(", ")} with read_attempt before citing ${toRead.length === 1 ? "it" : "them"}: a closure rests on what the attempt did, not on its line. Nothing was closed.`,
    );
  });

/** The main agent's tools that write: held back until it read its task. */
export const PLANNER_WRITES = [
  "create_exploration_intent",
  "create_finding_intent",
  "create_fact_check_intent",
  "propose_intent",
  "close_draft",
  "set_intent_order",
  "withdraw_intent",
  "record_round_disposition",
  "pause_goal",
  "resolve_planner_note",
  "ask_operator",
  "decide_waiting",
  "update_finding",
] as const satisfies readonly (keyof typeof PLANNER_TOOLS)[];

/** What a main agent's write is answered while its task is unread. */
export const taskUnread = (detail: string) =>
  new PlannerToolRefused({
    reason: "task_unread",
    detail,
    duplicate_of: null,
  });

/**
 * The main agent's handlers, built once per endpoint that serves them: the main agent's, and
 * its fallback's (`fallbackTools.ts`), which adds one read. `reads` is that
 * endpoint's own, so what one of the two read is never the other's reading.
 */
export const makePlannerHandlers = Effect.gen(function* () {
  const stores = yield* TargetStores;
  const harnesses = yield* PlannerHarnesses;
  // When this process runs workers (goal-loop slice 5a): the resolver read_attempt reads
  // a transcript with. Steering and stopping a worker are the butler's (ST3b-1).
  const resolver = yield* Effect.serviceOption(HarnessResolver);
  // Every live session's task and write gate (goal port slice F), when this process has it.
  const tasks = Option.getOrUndefined(
    yield* Effect.serviceOption(SessionTasks),
  );
  const read_task = yield* readTaskHandler;
  // The goal loop's signals (slice 6c): an intent promoted open is a dispatch check.
  const signals = yield* Effect.serviceOption(LoopSignals);
  // What each round's main agent has read this round (thin briefing fix 1, M2): one set
  // for this endpoint, in memory. A restart empties it, so the planner reads again.
  const reads = makeRoundReads();
  const graph = graphReads(stores);
  // The surface reads (surface tree ST2). A read by the round's main agent marks the
  // nodes it returned for, which is what lets an intent name them this round.
  const surface = surfaceReads(stores, {
    onNodesRead: (caller, nodeIds, observationIds) => {
      if (caller._tag !== "round") return;
      for (const nodeId of nodeIds) reads.mark(caller, "node", nodeId);
      for (const id of observationIds) reads.mark(caller, "line", id);
    },
  });
  const attempts = attemptReads(stores, Option.getOrUndefined(resolver));

  /**
   * Creates one intent of any kind a round may create (findings loop F5): the one path
   * all three creation tools take, so the budget, the approval rule, the worker choice
   * and the skills are held the same way whatever the kind. What a kind adds — a finding
   * intent's markers and links, a fact check's statement — travels in the input and is
   * checked by the store inside the write.
   */
  const createIntent = (
    caller: RoundCaller,
    input: {
      readonly kind: IntentKind;
      readonly operationId: string;
      readonly question: string;
      /** The surface nodes it names, by path (surface tree ST2). */
      readonly nodes: readonly string[];
      readonly anchorObservationIds?: readonly string[];
      readonly addressesDimension?: string | null;
      readonly suggestedInstanceId?: string | undefined;
      readonly suggestedModel?: string | undefined;
      readonly suggestedModelOptions?:
        readonly ModelOptionSelection[] | undefined;
      readonly markers?: readonly {
        readonly kind: "present" | "absent" | "negative_control";
        readonly text: string;
      }[];
      readonly linkedIntentIds?: readonly string[];
      readonly statement?: string;
      readonly factId?: string;
      readonly draftId?: string | null;
      readonly note?: string | null;
      readonly needsApproval: boolean;
      readonly approvalReason: string | null;
      readonly workerStages?: readonly number[];
      readonly workerDefinition: string | undefined;
      readonly workerSkills: unknown;
    },
  ) =>
    Effect.gen(function* () {
      /*
       * Its nodes resolve, and each was read this round (surface tree ST2): before
       * anything else, so an unread node refuses the whole call and nothing is written.
       *
       * Unless this operation already made its intent (ST2 review 1, N2). The reads are
       * in memory and a path can stop being a node, so an exact retry after a server
       * restart, or after a merge took the named path, was refused `unread` or
       * `unknown_node` for a write that had succeeded. The intent's id is derived from
       * the operation, so its being there says the operation was carried out; the store
       * then answers the retry itself — the original result, or `conflict` when the
       * input differs — and writes nothing either way.
       */
      const carriedOut = yield* onCallersStore(
        stores,
        caller.targetId,
        (store) =>
          store.intent(derivedIntentId(caller.callerScope, input.operationId)),
      );
      if (carriedOut === undefined)
        yield* refuseUnreadNodes(stores, reads, caller, input.nodes);
      // A worker the main agent names must be one of the target's loaded workers
      // (goal port slice F), refused by name otherwise.
      if (input.workerDefinition !== undefined) {
        const definitions = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) => agentDefinitionsFor(store, caller.targetId),
        );
        const problem = workerChoiceProblem(
          definitions,
          input.workerDefinition,
        );
        if (problem !== undefined)
          return yield* refused(
            "worker_definition",
            `${problem} list_harnesses lists the worker definitions you may name; nothing was created.`,
          );
      }
      // A level the suggested model does not offer is refused with the ones it does (fun
      // fix 1, L5), rather than stored and dropped to the default at dispatch.
      const suggestedOptions = input.suggestedModelOptions ?? [];
      if (suggestedOptions.length > 0) {
        const on = harnesses.optionsOf?.(
          input.suggestedInstanceId,
          input.suggestedModel,
        );
        const problem =
          on === undefined
            ? undefined
            : suggestedOptionsProblem(on, suggestedOptions);
        if (problem !== undefined)
          return yield* refused("invalid", `${problem} Nothing was created.`);
      }
      // Not a list of names (F3 review 1, L3): refused with the names it may be.
      const workerSkills = chosenSkills(input.workerSkills);
      if (workerSkills === "malformed") {
        const offered = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) => store.skillSet(caller.targetId),
        ).pipe(
          Effect.map((set) => [
            ...BIT_WORKER_SKILLS.map((skill) => skill.name),
            ...set.skills
              .filter(
                (skill) => skill.role === "worker" && skill.problem === null,
              )
              .map((skill) => skill.name ?? skill.folder),
          ]),
        );
        return yield* refused(
          "worker_skills",
          `worker_skills is a list of worker skill names, e.g. ["a-skill"]; ${JSON.stringify(input.workerSkills)} is not one. ${offered.length === 0 ? "This target offers none: leave worker_skills out." : `worker_skills may name: ${offered.join(", ")}.`} Nothing was created`,
        );
      }
      const added = yield* onCallersStore(stores, caller.targetId, (store) =>
        store
          .addRoundIntent(
            caller,
            {
              operationId: input.operationId,
              goalId: caller.goalId,
              // Derived, never minted. See `derivedIntentId` for why a fresh id would
              // make every retry a conflict.
              intentId: derivedIntentId(caller.callerScope, input.operationId),
              question: input.question,
              anchorObservationIds: input.anchorObservationIds ?? [],
              addressesDimension: input.addressesDimension ?? null,
              nodes: input.nodes,
              // Forwarded only when present, so an absent suggestion stays absent in the
              // store rather than becoming an empty opinion.
              ...(input.suggestedInstanceId === undefined
                ? {}
                : { suggestedInstanceId: input.suggestedInstanceId }),
              ...(input.suggestedModel === undefined
                ? {}
                : { suggestedModel: input.suggestedModel }),
              ...(input.suggestedModelOptions === undefined
                ? {}
                : { suggestedModelOptions: input.suggestedModelOptions }),
              // The kind and what it carries, only for a kind other than the default:
              // an exploration intent's receipt hashes as it did before kinds.
              ...(input.kind === "exploration" ? {} : { kind: input.kind }),
              ...(input.markers === undefined
                ? {}
                : { markers: input.markers }),
              ...(input.linkedIntentIds === undefined
                ? {}
                : { linkedIntentIds: input.linkedIntentIds }),
              ...(input.statement === undefined
                ? {}
                : { statement: input.statement }),
              ...(input.factId === undefined ? {} : { factId: input.factId }),
            },
            {
              draftId: input.draftId ?? null,
              note: input.note ?? null,
              needsApproval: input.needsApproval,
              approvalReason: input.approvalReason,
              workerStages: input.workerStages ?? [],
              workerDefinition: input.workerDefinition,
              workerSkills,
            },
          )
          .pipe(
            Effect.flatMap((added) =>
              Effect.map(store.intent(added.intentId), (stored) => ({
                ...added,
                status: stored?.status ?? "open",
                kind: stored?.kind ?? input.kind,
              })),
            ),
          ),
      );
      // Promoted open (slice 6c): the goal loop may start its first worker.
      if (added.status === "open" && !added.replayed)
        yield* announce(signals, {
          _tag: "intentOpened",
          targetId: caller.targetId,
          goalId: added.goalId,
          intentId: added.intentId,
        });
      return {
        intent_id: added.intentId,
        goal_id: added.goalId,
        anchored_to: added.anchoredTo,
        addresses_dimension_id: added.addressesDimensionId,
        top_level: added.topLevel,
        replayed: added.replayed,
        budget: added.budget,
        intents_added: added.intentsAdded,
        intents_remaining: Math.max(0, added.budget - added.intentsAdded),
        status: added.status,
        kind: added.kind,
        nodes: added.nodes ?? [],
      };
    });

  const handlers = PlannerToolkit.of(
    // Held to the role list at run time too: a handler not listed, or a listed tool
    // with no handler, stops the endpoint from being built (`mcp/roleToolkit.ts`).
    roleHandlers("main", {
      read_task,
      create_exploration_intent: Effect.fn("create_exploration_intent")(
        function* (input) {
          const caller = yield* roundCaller();
          // Read before build (thin briefing fix 1, M2): before anything else, so an
          // unread anchor refuses the whole call and nothing is written.
          yield* refuseUnreadAnchors(
            stores,
            reads,
            caller,
            input.anchor_observation_ids,
          );
          return yield* createIntent(caller, {
            kind: "exploration",
            operationId: input.operation_id,
            question: input.question,
            nodes: input.nodes,
            anchorObservationIds: input.anchor_observation_ids,
            addressesDimension: input.addresses_dimension ?? null,
            suggestedInstanceId: input.suggested_instance_id,
            suggestedModel: input.suggested_model,
            suggestedModelOptions: input.suggested_model_options,
            draftId: input.from_draft_id ?? null,
            note: input.note ?? null,
            needsApproval: input.needs_approval ?? false,
            approvalReason: input.approval_reason ?? null,
            workerStages: input.worker_stages ?? [],
            workerDefinition: input.worker_definition,
            workerSkills: input.worker_skills,
          });
        },
      ),

      /*
       * A side-quest for the operator (findings loop F8b): always proposed, never
       * claimed until approved. Read-before-build is taken here and handed to the store,
       * which raises it only for a proposal that would be new: a retry, and a question
       * the goal already has, are answered first — telling the planner it exists is more
       * use than telling it to read a node for a proposal that would write nothing.
       */
      propose_intent: Effect.fn("propose_intent")(function* (input) {
        const caller = yield* roundCaller();
        const anchors = input.anchor_observation_ids ?? [];
        const unread = yield* Effect.exit(
          refuseUnreadAnchors(stores, reads, caller, anchors).pipe(
            Effect.andThen(
              refuseUnreadNodes(stores, reads, caller, input.nodes),
            ),
          ),
        );
        const proposed = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) =>
            store.proposeRoundIntent(
              caller,
              {
                operationId: input.operation_id,
                goalId: caller.goalId,
                // Derived, never minted: see `derivedIntentId`.
                intentId: derivedIntentId(
                  caller.callerScope,
                  input.operation_id,
                ),
                question: input.question,
                anchorObservationIds: anchors,
                addressesDimension: null,
                nodes: input.nodes,
              },
              input.why,
              unread,
              input.from_draft_id ?? null,
            ),
        );
        // In YOLO mode it is open at once (round yolo1): the goal loop may start it.
        if (proposed.status === "open" && !proposed.replayed)
          yield* announce(signals, {
            _tag: "intentOpened",
            targetId: caller.targetId,
            goalId: caller.goalId,
            intentId: proposed.intentId,
          });
        return {
          intent_id: proposed.intentId,
          status: proposed.status,
          existing: proposed.existing,
          question: proposed.question,
          rejection_reason: proposed.rejectionReason,
          nodes: proposed.nodes,
          replayed: proposed.replayed,
          budget: proposed.budget,
          intents_added: proposed.intentsAdded,
          intents_remaining: Math.max(
            0,
            proposed.budget - proposed.intentsAdded,
          ),
        };
      }),

      // A claim to confirm against markers declared now (findings loop F5). Its
      // rules — a marker of each kind, links to this goal's exploration intents
      // with an observation each — are the store's, inside the write.
      create_finding_intent: Effect.fn("create_finding_intent")(
        function* (input) {
          const caller = yield* roundCaller();
          return yield* createIntent(caller, {
            kind: "finding",
            operationId: input.operation_id,
            question: input.question,
            nodes: input.nodes,
            markers: [
              ...input.present_markers.map((text) => ({
                kind: "present" as const,
                text,
              })),
              ...input.absent_markers.map((text) => ({
                kind: "absent" as const,
                text,
              })),
              ...input.negative_controls.map((text) => ({
                kind: "negative_control" as const,
                text,
              })),
            ],
            linkedIntentIds: input.linked_intent_ids,
            needsApproval: input.needs_approval ?? false,
            approvalReason: input.approval_reason ?? null,
            workerDefinition: input.worker_definition,
            workerSkills: input.worker_skills,
          });
        },
      ),

      // One statement about the target, checked by a worker (findings loop F5).
      create_fact_check_intent: Effect.fn("create_fact_check_intent")(
        function* (input) {
          const caller = yield* roundCaller();
          return yield* createIntent(caller, {
            kind: "fact_check",
            operationId: input.operation_id,
            question: input.question,
            nodes: input.nodes,
            statement: input.statement,
            ...(input.fact_id === undefined ? {} : { factId: input.fact_id }),
            needsApproval: input.needs_approval ?? false,
            approvalReason: input.approval_reason ?? null,
            workerDefinition: input.worker_definition,
            workerSkills: input.worker_skills,
          });
        },
      ),

      close_draft: Effect.fn("close_draft")(function* (input) {
        const caller = yield* roundCaller();
        // A closure reason must be specific (thin briefing 4), checked here rather
        // than in the parameter schema so the refusal is a tool answer the agent
        // reads, not a protocol error.
        if (!isSpecificReason(input.reason)) {
          return yield* refused(
            "invalid",
            `${SPECIFIC_REASON_REFUSAL} A closure reason is read as closing this draft only: cite the attempts and the conditions they tested, and say what it does not cover.`,
          );
        }
        // Later rounds read the reason cut at this length, and its end is what the
        // closure does not cover: refuse rather than lose it (D review 2, L2).
        if (Array.from(input.reason).length > CLOSURE_REASON_LINE_MAX) {
          return yield* refused(
            "invalid",
            `The reason is ${String(Array.from(input.reason).length)} characters; later rounds read at most ${String(CLOSURE_REASON_LINE_MAX)}. Say it in a sentence or two, keeping what the closure does not cover. Nothing was closed.`,
          );
        }
        // Read before citing (thin briefing fix 1, M2).
        yield* refuseUnreadCitations(stores, reads, caller, input.attempt_ids);
        const closed = yield* onCallersStore(stores, caller.targetId, (store) =>
          store.closeDraft(caller, {
            operationId: input.operation_id,
            intentId: derivedIntentId(
              caller.callerScope,
              `close:${input.operation_id}`,
            ),
            draftId: input.draft_id,
            attemptIds: input.attempt_ids,
            conditions: input.conditions,
            reason: input.reason,
          }),
        );
        return {
          intent_id: closed.intentId,
          draft_id: input.draft_id,
          replayed: closed.replayed,
        };
      }),

      set_intent_order: Effect.fn("set_intent_order")(function* (input) {
        const caller = yield* roundCaller();
        const length = Array.from(input.reason).length;
        if (input.reason.trim() === "" || length > ORDER_REASON_MAX) {
          return yield* refused(
            "invalid",
            `The reason is ${length > ORDER_REASON_MAX ? `${String(length)} characters; the operator reads it above the list, and it holds at most ${String(ORDER_REASON_MAX)}` : "blank"}. Say in a sentence or two why the first one starts first. Nothing was saved and the last order stands.`,
          );
        }
        const saved = yield* onCallersStore(stores, caller.targetId, (store) =>
          store.setIntentOrder(caller, {
            operationId: input.operation_id,
            intentIds: input.intent_ids,
            reason: input.reason.trim(),
          }),
        );
        return {
          goal_id: caller.goalId,
          run_order: saved.runOrder.map((each, at) => ({
            intent_id: each.intentId,
            runs_next: at + 1,
            listed: each.listed,
          })),
          awaiting_approval: saved.awaitingApproval,
          skipped: saved.skipped.map((each) => ({
            intent_id: each.intentId,
            why: each.why,
          })),
          replayed: saved.replayed,
        };
      }),

      withdraw_intent: Effect.fn("withdraw_intent")(function* (input) {
        const caller = yield* roundCaller();
        // The same two rules a draft's closure reason has: later rounds read both.
        if (!isSpecificReason(input.reason)) {
          return yield* refused(
            "invalid",
            `${SPECIFIC_REASON_REFUSAL} Say which result answered this intent or made it pointless. If neither happened, leave it open and put it last with set_intent_order. Nothing was withdrawn.`,
          );
        }
        if (Array.from(input.reason).length > CLOSURE_REASON_LINE_MAX) {
          return yield* refused(
            "invalid",
            `The reason is ${String(Array.from(input.reason).length)} characters; later rounds read at most ${String(CLOSURE_REASON_LINE_MAX)}. Say it in a sentence or two. Nothing was withdrawn.`,
          );
        }
        const attemptIds = input.attempt_ids ?? [];
        yield* refuseUnreadCitations(stores, reads, caller, attemptIds);
        const withdrawn = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) =>
            store.withdrawIntent(caller, {
              operationId: input.operation_id,
              intentId: input.intent_id,
              reason: input.reason,
              attemptIds,
            }),
        );
        return {
          intent_id: withdrawn.intentId,
          status: "closed_by_planner" as const,
          replayed: withdrawn.replayed,
        };
      }),

      read_drafts: Effect.fn("read_drafts")(function* () {
        const caller = yield* roundCaller();
        return yield* onCallersStore(stores, caller.targetId, (store) =>
          readDraftsOf(store, caller.roundId),
        );
      }),

      record_round_disposition: Effect.fn("record_round_disposition")(
        function* (input) {
          const caller = yield* roundCaller();
          const recorded = yield* onCallersStore(
            stores,
            caller.targetId,
            (store) =>
              store.recordRoundDisposition(
                caller,
                input.disposition,
                input.rationale,
                {
                  findingIds: input.finding_ids ?? [],
                  observationIds: input.observation_ids ?? [],
                  noFindingReason: input.no_finding_reason ?? undefined,
                },
              ),
          );
          // Met ended the goal (slice 6d): its wind-down asks every other agent of it
          // to wrap up. This round's main agent is the one finishing its turn, and is
          // not asked.
          if (recorded.goalEnded)
            yield* announce(signals, {
              _tag: "goalChanged",
              targetId: caller.targetId,
              goalId: caller.goalId,
            });
          return {
            round_id: recorded.roundId,
            goal_id: caller.goalId,
            disposition: recorded.disposition,
            goal_ended: recorded.goalEnded,
            intents_added: recorded.intentsAdded,
            ...(recorded.held ? { note: HELD_END_NOTE } : {}),
          };
        },
      ),

      pause_goal: Effect.fn("pause_goal")(function* (input) {
        return yield* pauseGoalFor(stores, yield* roundCaller(), input);
      }),

      resolve_planner_note: Effect.fn("resolve_planner_note")(
        function* (input) {
          const caller = yield* roundCaller();
          return yield* resolveNoteFor(stores, caller, input, "main");
        },
      ),

      ask_operator: Effect.fn("ask_operator")(function* (input) {
        const caller = yield* roundCaller();
        const asked = yield* onCallersStore(stores, caller.targetId, (store) =>
          store.askOperator(caller, {
            operationId: input.operation_id,
            question: input.question,
            suggestedAnswers: input.suggested_answers ?? [],
            why: input.why,
            intentIds: input.intent_ids ?? [],
          }),
        );
        return {
          question_id: asked.questionId,
          number: asked.number,
          replayed: asked.replayed,
          asked_this_round: asked.askedThisRound,
          questions_remaining: Math.max(
            0,
            PLANNER_QUESTIONS_PER_ROUND - asked.askedThisRound,
          ),
        };
      }),

      decide_waiting: Effect.fn("decide_waiting")(function* (input) {
        const caller = yield* roundCaller();
        const decided = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) =>
            store.decideWaiting(caller, {
              operationId: input.operation_id,
              itemId: input.item_id.trim(),
              decision: input.decision,
              reason: input.reason,
              answer: input.answer,
            }),
        );
        // Approved or resumed: the goal loop may start its worker.
        if (
          !decided.replayed &&
          (input.decision === "run" || input.decision === "resume")
        )
          yield* announce(signals, {
            _tag: "intentOpened",
            targetId: caller.targetId,
            goalId: caller.goalId,
            intentId: decided.itemId,
          });
        const waiting = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) => store.roundWaitingItems(caller.roundId),
        );
        return {
          item_id: decided.itemId,
          decision: input.decision,
          note: DECIDED_NOTES[input.decision],
          still_waiting: waiting.map((item) => item.itemId),
          replayed: decided.replayed,
        };
      }),

      ...graph,

      // The main agent's reads also mark what it has read this round (M2): marked
      // only on success, so a refused read never satisfies the gate.
      read_observation: Effect.fn("read_observation")(function* (input) {
        const found = yield* graph.read_observation(input);
        const caller = yield* McpInvocation;
        if (caller._tag === "round") {
          reads.mark(caller, "observation", input.observation_id);
          reads.mark(caller, "observation", found.observation_id);
        }
        return found;
      }),

      read_surface: surface.read_surface,
      read_constraints: readConstraintsHandler(stores),
      read_facts: readFactsHandler(stores),
      list_findings: listFindingsHandler(stores),
      read_finding: readFindingHandler(stores),
      update_finding: Effect.fn("update_finding")(function* (input) {
        const caller = yield* roundCaller();
        const updated = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) =>
            store.updateFinding(caller, {
              operationId: input.operation_id,
              findingId: input.finding_id,
              baseRevision: input.base_revision,
              ...(input.claim === undefined ? {} : { claim: input.claim }),
              ...(input.impact === undefined ? {} : { impact: input.impact }),
              ...(input.limitations === undefined
                ? {}
                : { limitations: input.limitations }),
              ...(input.observation_ids === undefined
                ? {}
                : { observationIds: input.observation_ids }),
              ...(input.evidence_ids === undefined
                ? {}
                : { evidenceIds: input.evidence_ids }),
              whatChanged: input.what_changed,
            }),
        );
        return {
          finding_id: updated.findingId,
          revision: updated.revision,
          changed: updated.changed,
          replayed: updated.replayed,
          note: updated.changed
            ? `${updated.findingId} is at revision ${String(updated.revision)}.`
            : `Nothing in this call differs from revision ${String(updated.revision)}, so no revision was made.`,
        };
      }),
      read_node_observations: surface.read_node_observations,
      read_ancestor_observations: surface.read_ancestor_observations,

      list_harnesses: Effect.fn("list_harnesses")(function* () {
        // Narrowed first: a tool a round may call is a tool only a round may call, and the
        // kind check is what says so.
        const caller = yield* roundCaller();
        const definitions = yield* onCallersStore(
          stores,
          caller.targetId,
          (store) => agentDefinitionsFor(store, caller.targetId),
        );
        return {
          harnesses: yield* harnesses.listed,
          // The target's loaded workers, by name and description (goal port slice F).
          worker_definitions: definitions
            .filter((definition) => definition.role === "worker")
            .map((definition) => ({
              id: definition.id,
              description: definition.description,
            })),
        };
      }),

      read_attempt: Effect.fn("read_attempt")(function* (input) {
        const found = yield* attempts.read_attempt(input);
        const caller = yield* McpInvocation;
        if (caller._tag === "round") {
          reads.mark(caller, "attempt", input.attempt_id);
          reads.mark(caller, "attempt", found.attempt.attempt_id);
        }
        return found;
      }),
    }),
  );
  return { stores, resolver, tasks, signals, reads, handlers };
});

export const PlannerToolkitLayer = PlannerToolkit.toLayer(
  // The writes wait for the round's main agent to read its task (goal port slice F).
  Effect.map(makePlannerHandlers, ({ tasks, handlers }) =>
    gateHandlers(tasks, handlers, PLANNER_WRITES, taskUnread),
  ),
);
