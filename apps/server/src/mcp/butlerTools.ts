/**
 * The butler's tools (surface tree ST3b-1): what a round's housekeeping stage may do before
 * the challengers and the main agent run.
 *
 * ## The grant is the tool list
 *
 * Served on its own endpoint (`butler/mcp`), whose middleware admits only a `butler`
 * credential — one minted per round and revoked when its stage ends. The tools are
 * `@bit/prompts`' `ROLE_TOOLS.butler`, in that order, and nothing else:
 *
 * - `steer_attempt` and `stop_attempt` — into a running worker attempt of its own goal, once
 *   each per attempt per round. **These are the butler's alone**: the main agent had them
 *   until this slice and has them no more, so one stage owns the duty and a worker is not
 *   steered twice in one round by two agents that did not see each other's steer.
 * - `resolve_planner_note` and `ask_operator` — the operator's housekeeping notes, and a
 *   question when one is too unclear to carry out. The main agent keeps both tools: a note
 *   the butler leaves is the main agent's to resolve, and the round's question limit is
 *   shared by the two.
 * - the reads — its goal's attempts, one observation, a node's observations and its
 *   ancestors', and the tree's skeleton.
 *
 * There is **no intent tool, no draft tool and no disposition**: a butler credential
 * presented at the planner endpoint is refused `401` before any tool list is produced, so it
 * cannot plan by naming a tool.
 *
 * ## The writes are the ones the main agent made
 *
 * The steer and the stop go through the same `WorkerSteering` and `WorkerStopping` the
 * planner endpoint used, under the round's id — so "once per attempt per round" is still one
 * count per round — and are recorded as the planner's (`stopped_by = 'planner'`): to a
 * worker and to the attempt table it is the planner speaking. What changed is who holds the
 * tool, and the scope its receipts and events are filed under (`<target>/butler/<round>`).
 */
import { PLANNER_QUESTIONS_PER_ROUND } from "@bit/contracts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { SessionTasks } from "../agent/sessionTasks";
import { derivedMessageId } from "../harness/messageId";
import { HarnessResolver } from "../harness/resolver";
import type { ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { WorkerSteering, WorkerStopping } from "../run/steering";
import {
  AttemptReadRefused,
  ReadAttemptArgs,
  ReadAttemptOutcome,
  attemptReads,
} from "./attemptReads";
import { ListAttemptsOutcome, goalAttemptsOf } from "./goalTools";
import { McpInvocation } from "./invocation";
import {
  AskOperatorArgs,
  AskOperatorOutcome,
  CHANNEL_REASONS,
  PlannerToolRefused,
  ReadObservationArgs,
  ReadObservationOutcome,
  ResolveNoteArgs,
  ResolveNoteOutcome,
  SteerAttempt,
  SteerAttemptRefused,
  StopAttempt,
  StopAttemptRefused,
  readGoalObservation,
  stopReasonProblem,
  unknownObservation,
} from "./plannerTools";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import {
  ReadAncestorObservations,
  ReadNodeObservations,
  ReadSurface,
  surfaceReads,
} from "./surfaceReads";
import { ReadTask, gateHandlers, readTaskHandler } from "./taskTool";

/* ── The tools whose words are the butler's own ──────────────────────────────── */

/**
 * `resolve_planner_note` as the butler is offered it. The same arguments and the same store
 * write as the main agent's; the description differs because the rule does: the main agent
 * must resolve every note, the butler only the housekeeping ones.
 */
export const BUTLER_RESOLVE_NOTE_DESCRIPTION = [
  "Resolve one HOUSEKEEPING note the operator sent the planner: a note that asks for",
  "running work to change, which you have carried out, or found nothing to carry out on.",
  "Leave every other note unresolved: a note that proposes what to test is the main",
  "agent's, which reads it later in this round. A note you leave loses nothing.",
  "",
  "  adopted  — you carried it out: name in intent_ids the intents whose workers you",
  "             steered or stopped, and say in reason what you did.",
  "  declined — no running worker was doing what it asks to change, and it asks for",
  "             nothing else: reason says exactly that, in words the operator reads on",
  "             the goal's Overview.",
  "",
  "Only this round's notes can be resolved: a note sent after the round started waits",
  "for the next round (reason 'note_not_in_round'), and a note is resolved once",
  "('note_resolved'). operation_id is yours: reuse it to retry safely.",
].join("\n");

export const ButlerResolvePlannerNote = Tool.make("resolve_planner_note", {
  description: BUTLER_RESOLVE_NOTE_DESCRIPTION,
  parameters: ResolveNoteArgs,
  success: ResolveNoteOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** `ask_operator` as the butler is offered it: the main agent's write, the butler's rule. */
export const BUTLER_ASK_OPERATOR_DESCRIPTION = [
  "Ask the operator one question. It is shown on the goal's Overview with the answers",
  "you suggest; the operator answers it in the goal chat, and later rounds read the",
  "answer as settled.",
  "",
  "ASK SPARINGLY: only when a note asks for running work to change and you cannot tell",
  "which work it means. A round may ask two questions in all, and the main agent, which",
  "runs after you, may need them. A question HOLDS NOTHING BACK: leave that note",
  "unresolved and carry on. You will not see the answer in this round.",
  "",
  "A question that repeats one already open or answered is refused with reason",
  "'duplicate_question', naming it.",
  "",
  "suggested_answers are short options the operator can pick (two or three is best).",
  "why says what the answer changes. intent_ids names intents of this goal it concerns,",
  "if any. operation_id is yours: reuse it to retry safely.",
].join("\n");

export const ButlerAskOperator = Tool.make("ask_operator", {
  description: BUTLER_ASK_OPERATOR_DESCRIPTION,
  parameters: AskOperatorArgs,
  success: AskOperatorOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ButlerListAttempts = Tool.make("list_attempts", {
  description: [
    "Every attempt made under this goal, oldest first: one row per execution of one",
    "intent by one worker, with its status, what it ran on, when it started and ended,",
    "its folder and how often its harness compacted its conversation.",
    "",
    'Your inbox\'s "Running now" already lists the attempts you can steer or stop, with',
    "what each has done. Use this for the ones that came before them on the same intent;",
    "read_attempt reads one in detail. Read-only.",
  ].join("\n"),
  parameters: Tool.EmptyParams,
  success: ListAttemptsOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ButlerReadAttempt = Tool.make("read_attempt", {
  description: [
    "Read one attempt of this goal in detail: its status, worker, handoff summary,",
    "observations (an inconclusive one with its inconclusive_reason), how its worker ended",
    "it, the steers it received, its folder and its transcript as far as bit can read it",
    "(if the transcript is gone from disk this says so). bit's own messages in the",
    "transcript are named, not quoted. Read-only.",
    "",
    "Read a running attempt here before you steer or stop it. An attempt of another goal",
    "is refused with reason 'not_yours'.",
  ].join("\n"),
  parameters: ReadAttemptArgs,
  success: ReadAttemptOutcome,
  failure: AttemptReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ButlerReadObservation = Tool.make("read_observation", {
  description: [
    "One observation of the goal you are working on, in full: its claim, outcome, the",
    "assets it linked, every case with its actors and ordered actions, the worker's",
    "interpretation and its limitations — then the untested dimensions it raised, each",
    "with its address and where it stands now.",
    "",
    "Your inbox names the observations a running worker has recorded, and",
    "read_node_observations those on a node: read one here before you judge a worker by",
    "it. Only this goal's observations can be read.",
  ].join("\n"),
  parameters: ReadObservationArgs,
  success: ReadObservationOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── The toolkit ────────────────────────────────────────────────────────────── */

export const ButlerToolkit = roleToolkit("butler", {
  read_task: ReadTask,
  steer_attempt: SteerAttempt,
  stop_attempt: StopAttempt,
  list_attempts: ButlerListAttempts,
  read_attempt: ButlerReadAttempt,
  resolve_planner_note: ButlerResolvePlannerNote,
  ask_operator: ButlerAskOperator,
  read_observation: ButlerReadObservation,
  read_node_observations: ReadNodeObservations,
  read_ancestor_observations: ReadAncestorObservations,
  read_surface: ReadSurface,
});

/** Whatever a butler's caller check refuses with, for the tool that asked. */
const NOT_A_BUTLER =
  "these are a planner round's butler's tools and this credential is not a butler's";

const refused = (
  reason: (typeof PlannerToolRefused.Type)["reason"],
  detail: string,
) => new PlannerToolRefused({ reason, detail, duplicate_of: null });

/**
 * The caller, narrowed to a round's butler. Unreachable through the transport — the
 * endpoint's middleware refuses any other credential `401` — and here so that the rule is
 * local to each handler rather than the middleware's alone.
 */
const butlerCaller = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  if (caller._tag !== "butler") {
    return yield* refused(
      "unauthorized",
      `${NOT_A_BUTLER}; nothing was read or recorded`,
    );
  }
  return caller;
});

/** A channel store failure as the tool's refusal; anything else is "unavailable". */
const asRefusal = (error: {
  readonly _tag: string;
  readonly reason?: string;
  readonly detail?: string;
}): PlannerToolRefused =>
  error._tag === "ChannelWriteRefused"
    ? refused(
        CHANNEL_REASONS.find((known) => known === error.reason) ?? "invalid",
        error.detail ?? "that write was refused",
      )
    : refused(
        "unavailable",
        "this target's database could not be reached, so nothing was read or recorded",
      );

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

export const ButlerToolkitLayer = ButlerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    // When this process runs workers: the supervisor a steer and a stop go through, and
    // the resolver read_attempt reads a transcript with.
    const steering = yield* Effect.serviceOption(WorkerSteering);
    const stopping = yield* Effect.serviceOption(WorkerStopping);
    const resolver = yield* Effect.serviceOption(HarnessResolver);
    // Every live session's task and write gate (goal port slice F), when this process has it.
    const tasks = Option.getOrUndefined(
      yield* Effect.serviceOption(SessionTasks),
    );
    const read_task = yield* readTaskHandler;
    const surface = surfaceReads(stores);
    const attempts = attemptReads(stores, Option.getOrUndefined(resolver));

    return ButlerToolkit.of(
      // Its writes wait for the butler to read its task, each refusing in its own tool's
      // words (goal port slice F).
      gateHandlers(
        tasks,
        gateHandlers(
          tasks,
          gateHandlers(
            tasks,
            roleHandlers("butler", {
              read_task,

              steer_attempt: Effect.fn("steer_attempt")(function* (input) {
                const caller = yield* McpInvocation;
                if (caller._tag !== "butler") {
                  return yield* new SteerAttemptRefused({
                    reason: "unauthorized",
                    detail: `${NOT_A_BUTLER}: only a round's butler steers a worker; nothing was sent or recorded`,
                  });
                }
                // The attempt must be this goal's: checked against the record first, so another
                // goal's attempt is refused as such whether or not it is running.
                const messageId = derivedMessageId(
                  caller.callerScope,
                  `steer_attempt:${input.operation_id}`,
                );
                const { owner, replay } = yield* withTargetStore(
                  stores,
                  caller.targetId,
                  (store) =>
                    Effect.gen(function* () {
                      const row = yield* store.loadAttempt(
                        input.attempt_id,
                        caller.targetId,
                      );
                      if (row === undefined)
                        return { owner: undefined, replay: undefined };
                      const intent = yield* store.intent(row.intent_id);
                      // A retry of an operation this server already delivered: its stored
                      // answer, whatever the attempt is doing now.
                      const before =
                        yield* store.attemptSteerByMessageId(messageId);
                      return {
                        owner: intent?.goalId ?? null,
                        replay:
                          before !== undefined &&
                          before.attemptId === input.attempt_id
                            ? {
                                intentId: row.intent_id,
                                at: before.deliveredAt,
                              }
                            : undefined,
                      };
                    }),
                ).pipe(
                  Effect.mapError(
                    (failure) =>
                      new SteerAttemptRefused({
                        reason: "not_delivered",
                        detail: `the target's database could not be read: ${failure.message}; nothing was sent`,
                      }),
                  ),
                );
                if (owner === undefined) {
                  return yield* new SteerAttemptRefused({
                    reason: "unknown_attempt",
                    detail: `no attempt ${input.attempt_id} is recorded in this target; nothing was sent`,
                  });
                }
                if (owner !== caller.goalId) {
                  return yield* new SteerAttemptRefused({
                    reason: "other_goal",
                    detail: `attempt ${input.attempt_id} works another goal's intent; a round steers only its own goal's workers, and nothing was sent or recorded`,
                  });
                }
                if (replay !== undefined) {
                  return {
                    attempt_id: input.attempt_id,
                    intent_id: replay.intentId,
                    // Only a steer the harness took is recorded (deliver, then record).
                    delivered: true,
                    delivered_at: new Date(replay.at).toISOString(),
                    replayed: true,
                  };
                }
                if (Option.isNone(steering)) {
                  return yield* new SteerAttemptRefused({
                    reason: "not_running",
                    detail: `no worker runs in this server, so attempt ${input.attempt_id} is not running; nothing was sent`,
                  });
                }
                const steered = yield* steering.value
                  .steer({
                    targetId: caller.targetId,
                    goalId: caller.goalId,
                    roundId: caller.roundId,
                    attemptId: input.attempt_id,
                    message: input.message,
                    callerScope: caller.callerScope,
                    operationId: input.operation_id,
                    messageId,
                  })
                  .pipe(
                    Effect.mapError(
                      (refusal) =>
                        new SteerAttemptRefused({
                          // `conflict` is the goal agent's receipt (slice 6a fix 2); a
                          // butler's steer never meets it, and its nearest word is this.
                          reason:
                            refusal.reason === "conflict"
                              ? "already_steered"
                              : refusal.reason,
                          detail: refusal.detail,
                        }),
                    ),
                  );
                return {
                  attempt_id: steered.attemptId,
                  intent_id: steered.intentId,
                  delivered: steered.delivered,
                  delivered_at: new Date(steered.deliveredAt).toISOString(),
                };
              }),

              stop_attempt: Effect.fn("stop_attempt")(function* (input) {
                const caller = yield* McpInvocation;
                if (caller._tag !== "butler") {
                  return yield* new StopAttemptRefused({
                    reason: "unauthorized",
                    detail: `${NOT_A_BUTLER}: only a round's butler stops a worker; nothing was sent or stopped`,
                  });
                }
                const messageId = derivedMessageId(
                  caller.callerScope,
                  `stop_attempt:${input.operation_id}`,
                );
                const read = yield* withTargetStore(
                  stores,
                  caller.targetId,
                  (store) =>
                    Effect.gen(function* () {
                      const row = yield* store.loadAttempt(
                        input.attempt_id,
                        caller.targetId,
                      );
                      if (row === undefined)
                        return {
                          owner: undefined,
                          row: undefined,
                          replay: undefined,
                        };
                      const intent = yield* store.intent(row.intent_id);
                      const replay =
                        yield* store.plannerStopByMessageId(messageId);
                      return { owner: intent?.goalId ?? null, row, replay };
                    }),
                ).pipe(
                  Effect.mapError(
                    (failure) =>
                      new StopAttemptRefused({
                        reason: "not_recorded",
                        detail: `the target's database could not be read: ${failure.message}; nothing was stopped`,
                      }),
                  ),
                );
                if (read.owner === undefined || read.row === undefined) {
                  return yield* new StopAttemptRefused({
                    reason: "unknown_attempt",
                    detail: `no attempt ${input.attempt_id} is recorded in this target; nothing was stopped`,
                  });
                }
                if (read.owner !== caller.goalId) {
                  return yield* new StopAttemptRefused({
                    reason: "other_goal",
                    detail: `attempt ${input.attempt_id} works another goal's intent; a round stops only its own goal's workers, and nothing was sent or stopped`,
                  });
                }
                // A retry of a stop this round already made: its stored answer.
                if (
                  read.replay !== undefined &&
                  read.replay.attemptId === input.attempt_id
                ) {
                  return {
                    attempt_id: input.attempt_id,
                    intent_id: read.replay.intentId,
                    stopped_at: new Date(read.replay.stoppedAt).toISOString(),
                    // What the stop recorded (goal port W1, B1 review nit).
                    message_delivered: read.replay.messageDelivered,
                    status:
                      read.row.status === "running" ? null : read.row.status,
                    replayed: true,
                  };
                }
                if (
                  read.row.stopped_by === "planner" &&
                  read.row.stop_round_id === caller.roundId
                ) {
                  return yield* new StopAttemptRefused({
                    reason: "already_stopped",
                    detail: `this round already stopped attempt ${input.attempt_id}: one stop per attempt per round, and nothing more was sent`,
                  });
                }
                const problem = stopReasonProblem(input.reason);
                if (problem !== undefined) {
                  return yield* new StopAttemptRefused({
                    reason: "invalid_reason",
                    detail: `${problem}; nothing was sent or stopped`,
                  });
                }
                if (Option.isNone(stopping)) {
                  return yield* new StopAttemptRefused({
                    reason: "not_running",
                    detail: `no worker runs in this server, so attempt ${input.attempt_id} is not running; nothing was stopped`,
                  });
                }
                const stopped = yield* stopping.value
                  .stop({
                    targetId: caller.targetId,
                    goalId: caller.goalId,
                    roundId: caller.roundId,
                    attemptId: input.attempt_id,
                    reason: input.reason
                      .replace(/[\s\u0085\u2028\u2029]+/gu, " ")
                      .trim(),
                    message: input.message,
                    callerScope: caller.callerScope,
                    operationId: input.operation_id,
                    messageId,
                  })
                  .pipe(
                    Effect.mapError(
                      (refusal) =>
                        new StopAttemptRefused({
                          reason: refusal.reason,
                          detail: refusal.detail,
                        }),
                    ),
                  );
                return {
                  attempt_id: stopped.attemptId,
                  intent_id: stopped.intentId,
                  stopped_at: new Date(stopped.stoppedAt).toISOString(),
                  message_delivered: stopped.messageDelivered,
                  status: stopped.status,
                };
              }),

              list_attempts: Effect.fn("list_attempts")(function* () {
                const caller = yield* butlerCaller();
                return yield* onStore(stores, caller.targetId, (store) =>
                  goalAttemptsOf(store, caller.goalId),
                );
              }),

              read_attempt: attempts.read_attempt,

              resolve_planner_note: Effect.fn("resolve_planner_note")(
                function* (input) {
                  const caller = yield* butlerCaller();
                  const resolved = yield* onStore(
                    stores,
                    caller.targetId,
                    (store) =>
                      store.resolveNote(caller, {
                        operationId: input.operation_id,
                        noteId: input.note_id,
                        outcome: input.outcome,
                        reason: input.reason,
                        intentIds: input.intent_ids ?? [],
                      }),
                  );
                  return {
                    note_id: resolved.noteId,
                    number: resolved.number,
                    outcome: resolved.outcome,
                    replayed: resolved.replayed,
                    unresolved_notes: resolved.unresolved.map(
                      (note) => note.number,
                    ),
                  };
                },
              ),

              ask_operator: Effect.fn("ask_operator")(function* (input) {
                const caller = yield* butlerCaller();
                const asked = yield* onStore(stores, caller.targetId, (store) =>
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

              read_observation: Effect.fn("read_observation")(
                function* (input) {
                  const caller = yield* butlerCaller();
                  const found = yield* onStore(
                    stores,
                    caller.targetId,
                    (store) =>
                      readGoalObservation(
                        store,
                        caller.goalId,
                        input.observation_id,
                      ),
                  );
                  if (found === undefined)
                    return yield* unknownObservation(
                      input.observation_id,
                      caller.goalId,
                    );
                  return found;
                },
              ),

              read_node_observations: surface.read_node_observations,
              read_ancestor_observations: surface.read_ancestor_observations,
              read_surface: surface.read_surface,
            }),
            ["resolve_planner_note", "ask_operator"],
            (detail) => refused("task_unread", detail),
          ),
          ["steer_attempt"],
          (detail) =>
            new SteerAttemptRefused({ reason: "task_unread", detail }),
        ),
        ["stop_attempt"],
        (detail) => new StopAttemptRefused({ reason: "task_unread", detail }),
      ),
    );
  }),
);
