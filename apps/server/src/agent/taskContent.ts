/**
 * What each role's `bit_read_task` returns, and the fingerprint its revision moves on (goal
 * port slice F).
 *
 * - **Worker**: its goal, its intent (with the open question the planner declared it for, ST5 F2) and the intent's neighbours (the goal's other intents,
 *   one short line each, as many as keep the task whole: ST4b, RV2-L3), and its briefing — the Worker attempt brief or the Next-worker handoff bit used to send as
 *   its first message. A new revision when its intent's question changes or the goal's set
 *   of intents does (an intent added beside it, one taken away).
 * - **Challenger and main agent**: the goal and the stage's briefing (the round brief, or
 *   the challenger stage brief with earlier drafts), whose intents are the task's one list
 *   (ST3c fix 1, RV-9: the graph's intents were listed beside it too, and a realistic goal's
 *   task then passed what Claude Code reads whole). **One revision for the whole stage**:
 *   nothing in it follows the graph any more; `list_intents` reads the graph live.
 * - **Butler** (surface tree ST3b-1): the goal and its inbox, built once when the round
 *   opened. **One revision for the whole stage**: nothing in it follows the graph, so the
 *   butler's own stop — which puts a worker's intent back to open a moment after the tool
 *   answered — does not close its gate again.
 * - **Goal agent**: its goal, and the goal's intents for orientation, one short line each,
 *   open and recent ones first, as many as fit what Claude Code reads whole (ST3c fix 1,
 *   RV-9). A new revision when the goal itself changes: its objective or its status.
 *
 * Every read is bit's state now, read outside any transaction.
 */
import {
  butlerTaskBody,
  goalPausedWords,
  goalTaskBody,
  intentShortLine,
  plannerTaskBody,
  rankIntents,
  readTaskText,
  TASK_TEXT_MAX_CHARS,
  taskOpenQuestion,
  workerTaskBody,
  YOLO_GOAL_TASK,
} from "@bit/prompts";
import { intentStatusWords } from "@bit/contracts";
import { contextLines, readContexts } from "../briefing/contexts";
import {
  pathHost,
  type StoredGoal,
  type StoredIntent,
} from "../persistence/store";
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

/**
 * How many of `total` lines a task built by `body` can list and keep its text within
 * {@link TASK_TEXT_MAX_CHARS}: every one when they all fit, else the most that do, found
 * by halving (ST3c fix 1, RV-9; ST4b, RV2-L3).
 */
const fittingCount = (total: number, body: (count: number) => unknown) => {
  const fits = (count: number) =>
    readTaskText(1, body(count)).length <= TASK_TEXT_MAX_CHARS;
  if (fits(total)) return total;
  let fitting = 0;
  let over = total;
  while (over - fitting > 1) {
    const middle = Math.floor((fitting + over) / 2);
    if (fits(middle)) fitting = middle;
    else over = middle;
  }
  return fitting;
};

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
    // The open question the planner declared it for, with its words (ST5 F2), so a worker
    // can name it without first reading the anchored observation. From the dimension's own
    // row, so a dismissal of the observation that raised it does not leave the question
    // without its words (Follow-ups D, RV-N2).
    const declared =
      own?.addressesDimension === null || own?.addressesDimension === undefined
        ? undefined
        : yield* store.dimensionText(own.addressesDimension);
    // The goal's other intents, one short line each: those on one of its intent's nodes
    // first, then open and recent ones; as many as keep the task whole (ST4b, RV2-L3).
    const nodes = yield* store.intentNodesForGoal(input.goalId);
    const mine = new Set(nodes.get(input.intentId) ?? []);
    const others = rankIntents(
      intents.filter((intent) => intent.intentId !== input.intentId),
    );
    const near = (intent: StoredIntent) =>
      (nodes.get(intent.intentId) ?? []).some((path) => mine.has(path));
    const lines = [
      ...others.filter(near),
      ...others.filter((intent) => !near(intent)),
    ].map((intent) =>
      intentShortLine({
        id: intent.intentId,
        kind: intent.kind,
        status: intentStatusWords(intent),
        nodes: nodes.get(intent.intentId),
        question: intent.question,
      }),
    );
    // What was reached through the hosts its intent's nodes are on (execution contexts). Not
    // in the fingerprint: another worker's record must not close this one's task gate.
    const hosts = new Set([...mine].map(pathHost));
    const contexts =
      goal === undefined || hosts.size === 0
        ? []
        : contextLines(
            (yield* readContexts(store, goal.targetId, input.goalId)).filter(
              (each) => hosts.has(each.host),
            ),
          );
    const body = (count: number) =>
      workerTaskBody({
        contexts,
        goal: goalView(goal, input.goalId),
        intent:
          own === undefined
            ? null
            : {
                ...intentView(own),
                ...(own.addressesDimension === null
                  ? {}
                  : {
                      open_question: taskOpenQuestion(
                        own.addressesDimension,
                        declared ?? "",
                      ),
                    }),
              },
        briefing: input.briefing,
        neighbours: lines.slice(0, count),
        notListed: lines.length - count,
      });
    return {
      task: body(fittingCount(lines.length, body)),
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

/**
 * A planner stage's task: its goal and the stage's briefing, whose intents are its one list;
 * one revision for the whole stage (this module's header).
 */
export const plannerTask = (
  store: Store,
  input: {
    readonly role: "main" | "fallback" | "challenger";
    readonly goalId: string;
    readonly roundId: string;
    readonly stage: number;
    readonly briefing: string;
  },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    return {
      task: plannerTaskBody({
        role: input.role,
        goal: goalView(goal, input.goalId),
        roundId: input.roundId,
        stage: input.stage,
        briefing: input.briefing,
      }),
      fingerprint: fingerprintOf([input.role, input.roundId, input.stage]),
    };
  });

/**
 * A goal agent's task: its goal, and the goal's intents one short line each, open and recent
 * ones first, as many as keep the task's text within {@link TASK_TEXT_MAX_CHARS}; the rest
 * counted with the read that lists them (ST3c fix 1, RV-9).
 */
export const goalAgentTask = (
  store: Store,
  input: { readonly goalId: string; readonly targetName: string },
): Effect.Effect<TaskContent, unknown> =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(input.goalId);
    const intents = yield* store.intentsForGoal(input.goalId);
    const nodes = yield* store.intentNodesForGoal(input.goalId);
    // Who paused it and why (round savepause1). The pause's time is in the fingerprint: paused
    // again for another reason between two messages, the goal has the same status.
    const pause = goal?.pausedByPlanner ?? null;
    const open = yield* store.openPause(input.goalId);
    const paused =
      open === undefined
        ? {}
        : {
            paused: goalPausedWords(
              pause === null
                ? "operator"
                : {
                    agent: pause.agent,
                    round: pause.roundNumber,
                    reason: pause.reason,
                    constraint: pause.constraint,
                  },
            ),
          };
    // YOLO mode as the goal stands (round yolo1): turned on or off, its agent is told so.
    const yolo = yield* store.yoloOf(input.goalId);
    const lines = rankIntents(intents).map((intent) =>
      intentShortLine({
        id: intent.intentId,
        kind: intent.kind,
        status: intentStatusWords(intent),
        nodes: nodes.get(intent.intentId),
        question: intent.question,
      }),
    );
    const body = (count: number) =>
      goalTaskBody({
        targetName: input.targetName,
        goal: {
          ...goalView(goal, input.goalId),
          ...paused,
          ...(yolo === undefined ? {} : { yolo: YOLO_GOAL_TASK }),
        },
        intents: lines.slice(0, count),
        notListed: lines.length - count,
      });
    return {
      task: body(fittingCount(lines.length, body)),
      fingerprint: fingerprintOf([
        goal?.title ?? null,
        goal?.status ?? null,
        ...(open === undefined ? [] : [String(open.pausedAt)]),
        ...(yolo === undefined ? [] : [`yolo ${String(yolo.since)}`]),
      ]),
    };
  });
