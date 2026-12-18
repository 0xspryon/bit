/**
 * A challenger stage's tools (goal-loop slice 4a): what one stage of the planner chain may
 * do before the main agent runs.
 *
 * ## The grant is the tool list
 *
 * Served on its own endpoint (`challenger/mcp`), whose middleware admits only a
 * `challenger` credential — one minted per stage and revoked when the stage ends. The tools
 * are `@bit/prompts`' `ROLE_TOOLS.challenger`, in that order, and nothing else:
 *
 * - `save_draft` and `append_suggestion` — the stage's only writes;
 * - `read_drafts` and the graph reads — the same reads the main agent has, `read_observation`
 *   among them (goal port G2).
 *
 * There is **no `create_exploration_intent`**, no `close_draft`, no disposition and nothing that stops a
 * worker: a challenger proposes, and the main agent alone decides what runs. A challenger
 * credential presented at the planner endpoint is refused `401` before any tool list is
 * produced, so it cannot call `create_exploration_intent` by naming it.
 */
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { optionalNoneId } from "@bit/contracts";

import { McpInvocation } from "./invocation";
import { SessionTasks } from "../agent/sessionTasks";
import { ReadConstraints, readConstraintsHandler } from "./constraintTools";
import { ReadFacts, readFactsHandler } from "./factTools";
import {
  ListFindings,
  ReadFinding,
  listFindingsHandler,
  readFindingHandler,
} from "./findingTools";
import { ReadTask, gateHandlers, readTaskHandler } from "./taskTool";
import {
  ListIntents,
  ListObservations,
  ListOpenQuestions,
  PlannerToolRefused,
  ReadObservation,
  ReadDrafts,
  CHAIN_REASONS,
  graphReads,
  readDraftsOf,
} from "./plannerTools";
import { ReadIntent } from "./intentRead";
import {
  ReadAncestorObservations,
  ReadNodeObservations,
  ReadSurface,
  surfaceReads,
} from "./surfaceReads";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import type { ObservationStore } from "../persistence/store";

/* ── save_draft ─────────────────────────────────────────────────────────────── */

export const SaveDraftArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and saves nothing twice; a new value for a new draft.",
  }),
  thesis: Schema.NonEmptyString.annotate({
    description:
      "What a bounded test would confirm or refute, as one claim under one condition where you can; a claim may span a flow of several requests. One way: never which of two alternatives holds — two alternatives are two drafts.",
  }),
  conditions: Schema.NonEmptyString.annotate({
    description:
      "The conditions it holds under: accounts, roles, state, timing.",
  }),
  requests: Schema.NonEmptyString.annotate({
    description: "The requests that would show it, concretely.",
  }),
  why_new: Schema.NonEmptyString.annotate({
    description:
      "Why it is new: which intent, observation or earlier draft it is not already.",
  }),
  // None is absent, null, "null" or blank: an ordinary draft (optional-nulls rule).
  side_quest_why: optionalNoneId(Schema.String, {
    description:
      "Only for a SIDE-QUEST — a direction outside this goal's objective but worth testing: why it is outside the objective and why it is worth testing anyway. Omit it for every other draft.",
  }),
});

export const SaveDraftOutcome = Schema.Struct({
  draft_id: Schema.String,
  replayed: Schema.Boolean,
  /** Drafts this stage has saved, this one included, and the most it may save. */
  saved: Schema.Int,
  limit: Schema.Int,
});

export const SaveDraft = Tool.make("save_draft", {
  description: [
    "Save one draft: a direction you think is worth testing, for the main agent to",
    "promote, close or leave. It runs nothing. Drafts are the only output of your stage",
    "that anybody reads — text you write is not parsed — and a stage may save at most",
    "the round's 'Intents per round' of them. Saving none is a legitimate answer when",
    "nothing is new.",
    "",
    "A SIDE-QUEST — something you saw, often in a goal this goal reads, that is outside",
    "this goal's objective but worth testing — is saved as a draft too, with",
    "side_quest_why. The main agent proposes it to the operator; it is not run unless",
    "the operator approves it.",
  ].join("\n"),
  parameters: SaveDraftArgs,
  success: SaveDraftOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── append_suggestion ──────────────────────────────────────────────────────── */

export const AppendSuggestionArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString,
  draft_id: Schema.NonEmptyString.annotate({
    description: "An EARLIER stage's draft, from read_drafts.",
  }),
  text: Schema.NonEmptyString.annotate({
    description:
      "What to change: narrow it, correct it, or split it. The main agent reads it with the draft.",
  }),
});

export const AppendSuggestionOutcome = Schema.Struct({
  suggestion_id: Schema.String,
  draft_id: Schema.String,
  replayed: Schema.Boolean,
});

export const AppendSuggestion = Tool.make("append_suggestion", {
  description: [
    "Append a suggestion to a draft an earlier stage saved: narrow it, correct it, or say",
    "it should be split. Use this rather than saving a near-copy of an earlier draft. It",
    "changes nothing by itself; the main agent reads it beside the draft.",
  ].join("\n"),
  parameters: AppendSuggestionArgs,
  success: AppendSuggestionOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── The toolkit ────────────────────────────────────────────────────────────── */

export const ChallengerToolkit = roleToolkit("challenger", {
  read_task: ReadTask,
  save_draft: SaveDraft,
  append_suggestion: AppendSuggestion,
  read_drafts: ReadDrafts,
  list_intents: ListIntents,
  // One intent in full (findings loop F5): what the briefing folds into a line.
  read_intent: ReadIntent,
  list_observations: ListObservations,
  read_observation: ReadObservation,
  // The surface tree (surface tree ST2): its skeleton on demand (the briefing prints only
  // the part this goal has something on — ST2 review 1, L1), and what the goal recorded
  // on a node and on its ancestors.
  read_surface: ReadSurface,
  // The approved constraints by node (surface tree ST3b-2).
  read_constraints: ReadConstraints,
  read_facts: ReadFacts,
  // The target's findings (findings loop F6a): read only.
  list_findings: ListFindings,
  read_finding: ReadFinding,
  read_node_observations: ReadNodeObservations,
  read_ancestor_observations: ReadAncestorObservations,
  list_open_questions: ListOpenQuestions,
});

const challengerCaller = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  if (caller._tag !== "challenger") {
    return yield* new PlannerToolRefused({
      reason: "unauthorized",
      detail:
        "these are a challenger stage's tools and this credential is not a challenger stage's; nothing was read or recorded",
      duplicate_of: null,
    });
  }
  return caller;
});

/** A chain store failure as the tool's refusal; anything else is "unavailable". */
const asRefusal = (error: {
  readonly _tag: string;
  readonly reason?: string;
  readonly detail?: string;
}): PlannerToolRefused => {
  if (error._tag === "ChainWriteRefused") {
    const reason =
      error.reason === "limit"
        ? "budget_spent"
        : (CHAIN_REASONS.find((known) => known === error.reason) ?? "stale");
    return new PlannerToolRefused({
      reason,
      detail: error.detail ?? "that write was refused",
      duplicate_of: null,
    });
  }
  return new PlannerToolRefused({
    reason: "unavailable",
    detail:
      "this target's database could not be reached, so nothing was read or recorded",
    duplicate_of: null,
  });
};

const onStore = <A>(
  stores: TargetStores["Service"],
  targetId: string,
  body: (
    store: ObservationStore["Service"],
  ) => Effect.Effect<A, { readonly _tag: string }>,
): Effect.Effect<A, PlannerToolRefused> =>
  withTargetStore(stores, targetId, body).pipe(
    Effect.mapError((error) => asRefusal(error as { readonly _tag: string })),
  );

export const ChallengerToolkitLayer = ChallengerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    const surface = surfaceReads(stores);
    // Every live session's task and write gate (goal port slice F), when this process has it.
    const tasks = Option.getOrUndefined(
      yield* Effect.serviceOption(SessionTasks),
    );
    const read_task = yield* readTaskHandler;
    return ChallengerToolkit.of(
      gateHandlers(
        tasks,
        roleHandlers("challenger", {
          read_task,
          save_draft: Effect.fn("save_draft")(function* (input) {
            const caller = yield* challengerCaller();
            const saved = yield* onStore(stores, caller.targetId, (store) =>
              store.saveDraft(caller, {
                operationId: input.operation_id,
                thesis: input.thesis,
                conditions: input.conditions,
                requests: input.requests,
                whyNew: input.why_new,
                // Only when given, so an ordinary draft's receipt hashes as before.
                ...(input.side_quest_why === undefined ||
                input.side_quest_why.trim() === ""
                  ? {}
                  : { sideQuestWhy: input.side_quest_why.trim() }),
              }),
            );
            return {
              draft_id: saved.draftId,
              replayed: saved.replayed,
              saved: saved.saved,
              limit: saved.limit,
            };
          }),
          append_suggestion: Effect.fn("append_suggestion")(function* (input) {
            const caller = yield* challengerCaller();
            const appended = yield* onStore(stores, caller.targetId, (store) =>
              store.appendSuggestion(caller, {
                operationId: input.operation_id,
                draftId: input.draft_id,
                text: input.text,
              }),
            );
            return {
              suggestion_id: appended.suggestionId,
              draft_id: input.draft_id,
              replayed: appended.replayed,
            };
          }),
          read_drafts: Effect.fn("read_drafts")(function* () {
            const caller = yield* challengerCaller();
            return yield* onStore(stores, caller.targetId, (store) =>
              readDraftsOf(store, caller.roundId),
            );
          }),
          ...graphReads(stores),
          read_surface: surface.read_surface,
          read_constraints: readConstraintsHandler(stores),
          read_facts: readFactsHandler(stores),
          list_findings: listFindingsHandler(stores),
          read_finding: readFindingHandler(stores),
          read_node_observations: surface.read_node_observations,
          read_ancestor_observations: surface.read_ancestor_observations,
        }),
        ["save_draft", "append_suggestion"],
        (detail) =>
          new PlannerToolRefused({
            reason: "task_unread",
            detail,
            duplicate_of: null,
          }),
      ),
    );
  }),
);
