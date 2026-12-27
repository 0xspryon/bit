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
 * - `resolve_planner_note` — the operator's housekeeping notes. The main agent keeps the
 *   tool: a note the butler leaves is the main agent's to resolve.
 * - `merge_path_segments` — sibling path segments that are ids of one kind into one
 *   template, by itself (round graphids). The operator undoes one on the Surface graph, and
 *   what they took out is refused here from then on.
 * - the reads — its goal's attempts, one observation, a node's observations and its
 *   ancestors', and the tree's skeleton.
 *
 * - `pause_goal` — the goal, when nothing in it can go on without the operator (round
 *   savepause1). It ends the round, so no later stage runs.
 *
 * There is **no intent tool, no draft tool and no disposition**: a butler credential
 * presented at the planner endpoint is refused `401` before any tool list is produced, so it
 * cannot plan by naming a tool.
 *
 * And **no `ask_operator`** (fix round 1; it had one in ST3b-1): nothing showed a butler its
 * question or the answer in a later round, and its questions were counted against the main
 * agent's two, so a butler could leave the main agent none. A note it cannot place is left
 * unresolved. A call of the name here is answered like any name outside the list — "Tool
 * 'ask_operator' not found" — and not with a sentence of its own: every butler session is
 * fresh and was never offered the tool, so no session can hold it from an older list.
 *
 * ## The writes are the ones the main agent made
 *
 * The steer and the stop go through the same `WorkerSteering` and `WorkerStopping` the
 * planner endpoint used, under the round's id — so "once per attempt per round" is still one
 * count per round — and are recorded as the planner's (`stopped_by = 'planner'`): to a
 * worker and to the attempt table it is the planner speaking. What changed is who holds the
 * tool, and the scope its receipts and events are filed under (`<target>/butler/<round>`).
 */
import {
  BUTLER_PAUSE_GOAL_DESCRIPTION,
  MERGE_SEGMENTS_RULE,
} from "@bit/prompts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { SessionTasks } from "../agent/sessionTasks";
import { derivedMessageId } from "../harness/messageId";
import { HarnessResolver } from "../harness/resolver";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import {
  ConstraintNotices,
  WorkerSteering,
  WorkerStopping,
} from "../run/steering";
import {
  AttemptReadRefused,
  ReadAttemptArgs,
  ReadAttemptOutcome,
  attemptReads,
} from "./attemptReads";
import {
  DecideConstraint,
  JudgeConstraint,
  ReadConstraints,
  constraintRefused,
  judgeConstraintFor,
  readConstraintsHandler,
} from "./constraintTools";
import { ReadFacts, readFactsHandler } from "./factTools";
import { ListAttemptsOutcome, goalAttemptsOf } from "./goalTools";
import { McpInvocation } from "./invocation";
import {
  PauseGoalArgs,
  PauseGoalOutcome,
  PlannerToolRefused,
  ReadObservationArgs,
  ReadObservationOutcome,
  ResolveNoteArgs,
  ResolveNoteOutcome,
  SteerAttempt,
  SteerAttemptRefused,
  StopAttempt,
  StopAttemptRefused,
  onCallersStore,
  pauseGoalFor,
  readObservationFor,
  resolveNoteFor,
  stopReasonProblem,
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
    "it. Only observations of this goal and of the goals it reads can be read.",
  ].join("\n"),
  parameters: ReadObservationArgs,
  success: ReadObservationOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const MergePathSegmentsArgs = Schema.Struct({
  paths: Schema.NonEmptyArray(Schema.NonEmptyString).annotate({
    description:
      "The sibling paths that are values of one kind, two or more, each a whole path: 127.0.0.1:8080/users/alice, 127.0.0.1:8080/users/bob. To add one to a template that is there, give it and the template: 127.0.0.1:8080/users/{id}.",
  }),
});

export const MergePathSegmentsOutcome = Schema.Struct({
  /** The template the segments are now. */
  template: Schema.String,
  note: Schema.String,
});

export class MergePathSegmentsRefused extends Schema.TaggedError<MergePathSegmentsRefused>()(
  "MergePathSegmentsRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "task_unread",
      "unknown_path",
      "invalid",
      "unavailable",
    ]),
    detail: Schema.String,
    /** The nearest paths that exist, for a path that names no node. */
    nearest: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const MergePathSegments = Tool.make("merge_path_segments", {
  description: [
    "Make sibling path segments that are ids of one kind one template, {id}:",
    "/exchanges/ex_2625c5ee236e and /exchanges/ex_ad33c06e7d6c become /exchanges/{id}.",
    'Your inbox lists the places to look at under "Path segments".',
    "",
    MERGE_SEGMENTS_RULE,
    "",
    "Everything recorded on the segments is on the template afterwards, and nothing is",
    "lost: observations, questions, intents and constraints move with them, and the paths",
    "running workers hold keep working. Nobody approves it; the operator sees it and can",
    "take a segment out again. One they took out is refused here: leave it.",
  ].join("\n"),
  parameters: MergePathSegmentsArgs,
  success: MergePathSegmentsOutcome,
  failure: MergePathSegmentsRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ButlerPauseGoal = Tool.make("pause_goal", {
  description: BUTLER_PAUSE_GOAL_DESCRIPTION,
  parameters: PauseGoalArgs,
  success: PauseGoalOutcome,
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
  merge_path_segments: MergePathSegments,
  // Its goal's proposals, judged (surface tree ST3b-2), and the approved ones by node.
  judge_constraint: JudgeConstraint,
  // Its place in YOLO mode (round yolo1): the endpoint lists one of the two.
  decide_constraint: DecideConstraint,
  pause_goal: ButlerPauseGoal,
  read_constraints: ReadConstraints,
  read_facts: ReadFacts,
  read_observation: ButlerReadObservation,
  read_node_observations: ReadNodeObservations,
  read_ancestor_observations: ReadAncestorObservations,
  read_surface: ReadSurface,
});

/** Whatever a butler's caller check refuses with, for the tool that asked. */
const NOT_A_BUTLER =
  "these are a planner round's butler's tools and this credential is not a butler's";

const refused = (reason: PlannerToolRefused["reason"], detail: string) =>
  new PlannerToolRefused({ reason, detail, duplicate_of: null });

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

export const ButlerToolkitLayer = ButlerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    // When this process runs workers: the supervisor a steer and a stop go through, and
    // the resolver read_attempt reads a transcript with.
    const steering = yield* Effect.serviceOption(WorkerSteering);
    const stopping = yield* Effect.serviceOption(WorkerStopping);
    // Where an approved constraint is told to the workers it reaches, when this process
    // runs them (surface tree ST3b-2).
    const notices = yield* Effect.serviceOption(ConstraintNotices);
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
            gateHandlers(
              tasks,
              gateHandlers(
                tasks,
                roleHandlers("butler", {
                  read_task,

                  judge_constraint: Effect.fn("judge_constraint")(
                    function* (input) {
                      const caller = yield* McpInvocation;
                      return yield* judgeConstraintFor(
                        stores,
                        notices,
                        caller,
                        input,
                      );
                    },
                  ),
                  decide_constraint: Effect.fn("decide_constraint")(
                    function* (input) {
                      const caller = yield* McpInvocation;
                      return yield* judgeConstraintFor(
                        stores,
                        notices,
                        caller,
                        {
                          operation_id: input.operation_id,
                          constraint_id: input.constraint_id,
                          decision: input.decision,
                          remark: input.reason,
                        },
                        true,
                      );
                    },
                  ),
                  read_constraints: readConstraintsHandler(stores),
                  read_facts: readFactsHandler(stores),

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
                        stopped_at: new Date(
                          read.replay.stoppedAt,
                        ).toISOString(),
                        // What the stop recorded (goal port W1, B1 review nit).
                        message_delivered: read.replay.messageDelivered,
                        status:
                          read.row.status === "running"
                            ? null
                            : read.row.status,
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
                    return yield* onCallersStore(
                      stores,
                      caller.targetId,
                      (store) => goalAttemptsOf(store, caller.goalId),
                    );
                  }),

                  read_attempt: attempts.read_attempt,

                  // The main agent's own bodies (`plannerTools.ts`), under the butler's
                  // caller check: one write and one read, written once.
                  resolve_planner_note: Effect.fn("resolve_planner_note")(
                    function* (input) {
                      const caller = yield* butlerCaller();
                      return yield* resolveNoteFor(
                        stores,
                        caller,
                        input,
                        "butler",
                      );
                    },
                  ),

                  pause_goal: Effect.fn("pause_goal")(function* (input) {
                    return yield* pauseGoalFor(
                      stores,
                      yield* butlerCaller(),
                      input,
                    );
                  }),

                  merge_path_segments: Effect.fn("merge_path_segments")(
                    function* (input) {
                      const caller = yield* McpInvocation;
                      if (caller._tag !== "butler")
                        return yield* new MergePathSegmentsRefused({
                          reason: "unauthorized",
                          detail: `${NOT_A_BUTLER}; nothing was merged`,
                          nearest: [],
                        });
                      const template = yield* withTargetStore(
                        stores,
                        caller.targetId,
                        (store) =>
                          store.mergeSurfaceNodes(
                            caller.targetId,
                            { paths: input.paths },
                            caller.callerScope,
                          ),
                      ).pipe(
                        Effect.mapError((failure) =>
                          failure._tag === "SurfaceRefused"
                            ? new MergePathSegmentsRefused({
                                reason: failure.reason,
                                detail: failure.detail,
                                nearest: [...failure.nearest],
                              })
                            : new MergePathSegmentsRefused({
                                reason: "unavailable",
                                detail: `the target's database could not be written: ${failure.message}; nothing was merged`,
                                nearest: [],
                              }),
                        ),
                      );
                      return {
                        template,
                        note: "Merged. What is recorded under these segments from now on is on the template, and the old paths name it.",
                      };
                    },
                  ),

                  read_observation: Effect.fn("read_observation")(
                    function* (input) {
                      const caller = yield* butlerCaller();
                      return yield* readObservationFor(
                        stores,
                        caller,
                        input.observation_id,
                      );
                    },
                  ),

                  read_node_observations: surface.read_node_observations,
                  read_ancestor_observations:
                    surface.read_ancestor_observations,
                  read_surface: surface.read_surface,
                }),
                ["merge_path_segments"],
                (detail) =>
                  new MergePathSegmentsRefused({
                    reason: "task_unread",
                    detail,
                    nearest: [],
                  }),
              ),
              ["judge_constraint", "decide_constraint"],
              (detail) => constraintRefused("task_unread", detail),
            ),
            ["resolve_planner_note", "pause_goal"],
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
