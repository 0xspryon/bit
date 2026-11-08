/**
 * What each running worker attempt has done so far, as this process watched it (goal-loop
 * slice 5a): its tool calls and its last few actions.
 *
 * **In memory, and only for attempts this process supervises.** The run supervisor counts
 * the `toolCall` entries it reads off each attempt's narration and keeps the last few; the
 * round briefing's "Running now" reads them (`briefing/goalBriefing.ts`). Nothing here is a
 * record: the attempt row, its observations and its transcript are. A restart forgets it,
 * which is right — an attempt this process does not supervise is not running here.
 *
 * Its own service rather than a method of `RunSupervisor`, because the plan supervisor reads
 * it while building a round's briefing and the two supervisors are siblings in the
 * composition root: neither may require the other.
 */
import { Context, Effect, Layer } from "effect";

/** How many recent actions are kept per attempt. */
export const RECENT_ACTIONS = 5;

/** One running attempt's activity. */
export interface AttemptActivity {
  readonly attemptId: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly intentId: string;
  readonly startedAt: number;
  readonly toolCalls: number;
  /** The last few actions, oldest first: `tool: input`, one line each. */
  readonly lastActions: readonly string[];
}

export class WorkerActivity extends Context.Service<
  WorkerActivity,
  {
    /** Starts tracking an attempt. */
    readonly begin: (attempt: {
      readonly attemptId: string;
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId: string;
      readonly startedAt: number;
    }) => Effect.Effect<void>;
    /** Counts one tool call and keeps it among the recent actions. */
    readonly toolCall: (
      attemptId: string,
      action: string,
    ) => Effect.Effect<void>;
    /** Stops tracking an attempt: it is no longer running here. */
    readonly end: (attemptId: string) => Effect.Effect<void>;
    /** The running attempts of one goal, oldest first. */
    readonly forGoal: (
      goalId: string,
    ) => Effect.Effect<readonly AttemptActivity[]>;
    /** One running attempt, or `undefined`. */
    readonly of: (
      attemptId: string,
    ) => Effect.Effect<AttemptActivity | undefined>;
  }
>()("bit/run/WorkerActivity") {
  static readonly layer: Layer.Layer<WorkerActivity> = Layer.sync(
    WorkerActivity,
    () => makeWorkerActivity(),
  );
}

/** A registry of its own: what a supervisor uses when none is shared with it. */
export const makeWorkerActivity = (): WorkerActivity["Service"] => {
  const held = new Map<string, AttemptActivity>();
  return WorkerActivity.of({
    begin: (attempt) =>
      Effect.sync(() => {
        held.set(attempt.attemptId, {
          ...attempt,
          toolCalls: 0,
          lastActions: [],
        });
      }),
    toolCall: (attemptId, action) =>
      Effect.sync(() => {
        const before = held.get(attemptId);
        if (before === undefined) return;
        held.set(attemptId, {
          ...before,
          toolCalls: before.toolCalls + 1,
          lastActions: [...before.lastActions, action].slice(-RECENT_ACTIONS),
        });
      }),
    end: (attemptId) =>
      Effect.sync(() => {
        held.delete(attemptId);
      }),
    forGoal: (goalId) =>
      Effect.sync(() =>
        [...held.values()]
          .filter((entry) => entry.goalId === goalId)
          .sort((a, b) => a.startedAt - b.startedAt),
      ),
    of: (attemptId) => Effect.sync(() => held.get(attemptId)),
  });
};
