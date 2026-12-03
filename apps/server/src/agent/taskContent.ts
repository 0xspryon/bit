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
 * - **Butler** (surface tree ST3b-1): the goal and its inbox, built once when the round
 *   opened. **One revision for the whole stage**: nothing in it follows the graph, so the
 *   butler's own stop — which puts a worker's intent back to open a moment after the tool
 *   answered — does not close its gate again.
 * - **Goal agent**: its goal, and the goal's intents for orientation. A new revision when the
 *   goal itself changes: its objective or its status.
 *
 * Every read is bit's state now, read outside any transaction.
 */
import {
  butlerTaskBody,
  goalTaskBody,
  plannerTaskBody,
  workerTaskBody,
} from "@bit/prompts";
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
    /**
     * The attempt reads its goal's observations itself (*Workers' observations: pulled*,
     * surface tree ST2): its task opens with the reads to make first, and its intent's
     * nodes as the tree stands at this read.
     */
    readonly pulled?: boolean | undefined;
  },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    const intents = yield* store.intentsForGoal(input.goalId);
    const own = intents.find((intent) => intent.intentId === input.intentId);
    const readFirst =
      input.pulled === true
        ? yield* store.intentNodePaths(input.intentId)
        : undefined;
    const neighbours = intents.filter(
      (intent) => intent.intentId !== input.intentId,
    );
    return {
      task: workerTaskBody({
        goal: goalView(goal, input.goalId),
        intent: own === undefined ? null : intentView(own),
        briefing: input.briefing,
        neighbours: neighbours.map(intentView),
        readFirst,
      }),
      fingerprint: fingerprintOf({
        question: own?.question ?? null,
        intents: intents
          .map((intent) => [intent.intentId, intent.question])
          .sort(),
      }),
    };
  });

/** The butler's task: its goal and its inbox; one revision (this module's header). */
export const butlerTask = (
  store: Store,
  input: {
    readonly goalId: string;
    readonly roundId: string;
    readonly stage: number;
    readonly briefing: string;
  },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    return {
      task: butlerTaskBody({
        goal: goalView(goal, input.goalId),
        roundId: input.roundId,
        stage: input.stage,
        briefing: input.briefing,
      }),
      fingerprint: fingerprintOf(["butler", input.roundId]),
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
      task: plannerTaskBody({
        role: input.role,
        goal: goalView(goal, input.goalId),
        roundId: input.roundId,
        stage: input.stage,
        briefing: input.briefing,
        intents: intents.map(intentView),
      }),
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
      task: goalTaskBody({
        targetName: input.targetName,
        goal: goalView(goal, input.goalId),
        intents: intents.map(intentView),
      }),
      fingerprint: fingerprintOf([goal?.title ?? null, goal?.status ?? null]),
    };
  });
