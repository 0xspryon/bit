/**
 * A steer from a planner round's main agent into a running worker attempt (goal-loop slice
 * 5a, decision 4): its input, its answer, its refusal, and the one service that delivers it.
 *
 * Its own module, apart from `run/supervisor.ts`, so the planner's MCP toolkit can name it
 * without importing the supervisor — which imports the control plane, which builds the MCP
 * endpoints: a cycle. The composition root hands the supervisor's `steer` over as
 * {@link WorkerSteering}.
 */
import { Context, Effect, Layer, PubSub, Schema } from "effect";

/** A steer into a running attempt (goal-loop slice 5a, decision 4). */
export interface AttemptSteerInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly attemptId: string;
  readonly message: string;
  /** Who sends it, for the record: the round's caller scope. */
  readonly callerScope: string;
  readonly operationId: string;
  /** Deterministic per steer (`derivedMessageId`), so a retry is not delivered twice. */
  readonly messageId: string;
}

/** A steer the harness took, and its record. */
export interface AttemptSteered {
  readonly attemptId: string;
  readonly intentId: string;
  readonly messageId: string;
  readonly deliveredAt: number;
  /** False when the harness had this message id already: nothing was sent again. */
  readonly delivered: boolean;
}

/**
 * Why a steer was not delivered, and nothing was recorded.
 *
 * - `not_running` — the attempt is not running in this process (settled, or never here).
 * - `other_goal` — the attempt belongs to another goal than the round's.
 * - `already_steered` — this round already steered that attempt.
 * - `not_delivered` — the harness refused it or could not be reached.
 */
export class AttemptSteerRefused extends Schema.TaggedError<AttemptSteerRefused>()(
  "AttemptSteerRefused",
  {
    reason: Schema.Literals([
      "not_running",
      "other_goal",
      "already_steered",
      "not_delivered",
      // An operation id that already named another request (slice 6a, fix 2, F1).
      "conflict",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** What delivers a steer: the run supervisor's `steer`, as the MCP endpoint is given it. */
export class WorkerSteering extends Context.Service<
  WorkerSteering,
  {
    readonly steer: (
      input: AttemptSteerInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
  }
>()("bit/run/WorkerSteering") {}

/**
 * A message from a goal-agent session into a running attempt of its own goal (goal-loop
 * slice 6a, `message_worker`): delivered preemptively with the attempt steer's mechanism,
 * then recorded with the session — never the other way round.
 */
export interface GoalWorkerMessageInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId: string;
  readonly attemptId: string;
  readonly message: string;
  readonly why: string;
  /** The critical action the operator approved for it, or null for a message sent at once. */
  readonly actionId: string | null;
  /** Who sends it, for the record: the session's caller scope. */
  readonly callerScope: string;
  readonly operationId: string;
  /** Deterministic per message (`derivedMessageId`), so a retry is not delivered twice. */
  readonly messageId: string;
}

/** What delivers a goal agent's worker message: the run supervisor's `goalMessage`. */
export class GoalWorkerMessaging extends Context.Service<
  GoalWorkerMessaging,
  {
    readonly message: (
      input: GoalWorkerMessageInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
  }
>()("bit/run/GoalWorkerMessaging") {}

/** One attempt that just settled, as {@link AttemptSettlements} carries it. */
export interface AttemptSettled {
  readonly targetId: string;
  readonly attemptId: string;
  /** Its terminal status: `succeeded`, `failed`, `interrupted`, `uncertain`. */
  readonly status: string;
}

/**
 * Every attempt this process settles, as it settles (goal-loop slice 6a, fix 1): what lets
 * a pending critical action about a worker that is no longer running be withdrawn at once.
 * Its own service, not a call into `plan/`, for {@link WorkerSteering}'s reason: the
 * critical actions depend on the supervisor, so the supervisor cannot depend on them.
 */
export class AttemptSettlements extends Context.Service<
  AttemptSettlements,
  {
    readonly published: PubSub.PubSub<AttemptSettled>;
  }
>()("bit/run/AttemptSettlements") {
  static readonly layer: Layer.Layer<AttemptSettlements> = Layer.effect(
    AttemptSettlements,
    Effect.map(PubSub.unbounded<AttemptSettled>(), (published) =>
      AttemptSettlements.of({ published }),
    ),
  );
}
