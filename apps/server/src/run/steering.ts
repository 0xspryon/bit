/**
 * A steer from a planner round's main agent into a running worker attempt (goal-loop slice
 * 5a, decision 4): its input, its answer, its refusal, and the one service that delivers it.
 *
 * Its own module, apart from `run/supervisor.ts`, so the planner's MCP toolkit can name it
 * without importing the supervisor — which imports the control plane, which builds the MCP
 * endpoints: a cycle. The composition root hands the supervisor's `steer` over as
 * {@link WorkerSteering}.
 */
import { Context, Schema, type Effect } from "effect";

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
