/**
 * What each role's `bit_read_task` returns, and the fingerprint its revision moves on (goal
 * port slice F).
 *
 * - **Worker**: its goal, its intent and the intent's neighbours (the goal's other intents),
 *   and its briefing — the Worker attempt brief or the Next-worker handoff bit used to send as
 *   its first message. A new revision when its intent's question changes or the goal's set
 *   of intents does (an intent added beside it, one taken away).
 * - **Challenger and main agent**: the goal, the whole graph's intents with their statuses,
 *   and the stage's briefing (the round brief, or the challenger stage brief with earlier
 *   drafts). A new revision when an intent is added, reworded or changes status — the
 *   session's own writes excepted (`sessionTasks.ts`).
 * - **Goal agent**: its goal, and the goal's intents for orientation. A new revision when the
 *   goal itself changes: its objective or its status.
 *
 * Every read is bit's state now, read outside any transaction.
 */
import type { StoredGoal, StoredIntent } from "../persistence/store";
import type { ObservationStore } from "../persistence/store";
import { Effect } from "effect";

import { fingerprintOf, type TaskContent } from "./sessionTasks";

type Store = ObservationStore["Service"];

const goalView = (goal: StoredGoal | undefined, goalId: string) => ({
  id: goalId,
  objective: goal?.title ?? null,
  status: goal?.status ?? null,
});

const intentView = (intent: StoredIntent) => ({
  id: intent.intentId,
  question: intent.question,
  status: intent.status,
  anchored_to: intent.anchoredTo,
});

/** A worker's task: its intent, its neighbours and its briefing. */
export const workerTask = (
  store: Store,
  input: {
    readonly goalId: string;
    readonly intentId: string;
    readonly briefing: string;
  },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    const intents = yield* store.intentsForGoal(input.goalId);
    const own = intents.find((intent) => intent.intentId === input.intentId);
    const neighbours = intents.filter(
      (intent) => intent.intentId !== input.intentId,
    );
    return {
      task: {
        role: "worker",
        goal: goalView(goal, input.goalId),
        intent: own === undefined ? null : intentView(own),
        briefing: input.briefing,
        graph: { neighbours: neighbours.map(intentView) },
      },
      fingerprint: fingerprintOf({
        question: own?.question ?? null,
        intents: intents
          .map((intent) => [intent.intentId, intent.question])
          .sort(),
      }),
    };
  });

/** A planner stage's task: the whole graph's intents and the stage's briefing. */
export const plannerTask = (
  store: Store,
  input: {
    readonly role: "main" | "challenger";
    readonly goalId: string;
    readonly roundId: string;
    readonly stage: number;
    readonly briefing: string;
  },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    const intents = yield* store.intentsForGoal(input.goalId);
    return {
      task: {
        role: input.role,
        goal: goalView(goal, input.goalId),
        round: { id: input.roundId, stage: input.stage },
        briefing: input.briefing,
        graph: { intents: intents.map(intentView) },
      },
      fingerprint: fingerprintOf(
        intents
          .map((intent) => [intent.intentId, intent.question, intent.status])
          .sort(),
      ),
    };
  });

/** A goal agent's task: its goal, and the goal's intents. */
export const goalAgentTask = (
  store: Store,
  input: { readonly goalId: string; readonly targetName: string },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    const intents = yield* store.intentsForGoal(input.goalId);
    return {
      task: {
        role: "goal",
        target: input.targetName,
        goal: goalView(goal, input.goalId),
        briefing:
          "You hold this goal's long view with the operator. Read the record with your tools before you answer; the intents below are where the goal stands now.",
        graph: { intents: intents.map(intentView) },
      },
      fingerprint: fingerprintOf([goal?.title ?? null, goal?.status ?? null]),
    };
  });
