/**
 * What a butler's `bit_read_task` holds, and that it stays at one revision (surface tree
 * ST3b-1) — against the main agent's task over the same goal, which follows the graph.
 *
 * The live check found why this matters: a butler that stopped a worker had its next call
 * refused `task_unread`, because the stop put the worker's intent back to open a moment
 * after the tool answered, and the task it held listed the goal's intents.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";

import { openStartedGoal } from "../persistence/fixtures";
import { ObservationStore, operatorScope } from "../persistence/store";
import { SessionTasks } from "./sessionTasks";
import { butlerTask, plannerTask } from "./taskContent";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const TARGET = "target-1";
const GOAL = "goal-1";
const ROUND = "rnd_1";
const INBOX = "# Butler inbox\n\n## Running now (1)\n";

const seed = (store: ObservationStore["Service"], intentId: string) =>
  store.seedAttempt({
    targetId: TARGET,
    goalId: GOAL,
    goal: "Coupons apply once.",
    intentId,
    question: `Question of ${intentId}?`,
    attemptId: `attempt-${intentId}`,
    workerId: "worker-1",
    harnessInstanceId: "claude-code",
    providerId: "anthropic",
    modelId: "claude-haiku-4-5",
    modelOptions: null,
    harnessSessionId: `ses_${intentId}`,
  });

const run = <A, E>(
  use: (
    store: ObservationStore["Service"],
    tasks: SessionTasks["Service"],
  ) => Effect.Effect<A, E>,
) => {
  const directory = mkdtempSync(join(tmpdir(), "bit-task-content-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const tasks = yield* SessionTasks;
        yield* openStartedGoal(
          store,
          { callerScope: operatorScope(TARGET), targetId: TARGET },
          {
            operationId: "open-goal-1",
            goalId: GOAL,
            title: "Coupons apply once.",
          },
        );
        yield* seed(store, "intent-1");
        return yield* use(store, tasks);
      }).pipe(
        Effect.provide(
          Layer.merge(
            ObservationStore.layer(join(directory, "hunt.sqlite")),
            SessionTasks.layer,
          ),
        ),
      ),
    ),
  );
};

describe("the butler's task (surface tree ST3b-1)", () => {
  test("it is the goal and its inbox, with no intent list; the main agent's has none beside its briefing either (ST3c fix 1, RV-9)", async () => {
    const outcome = await run((store) =>
      Effect.gen(function* () {
        const butler = yield* butlerTask(store, {
          goalId: GOAL,
          roundId: ROUND,
          stage: 0,
          briefing: INBOX,
        });
        const main = yield* plannerTask(store, {
          role: "main",
          goalId: GOAL,
          roundId: ROUND,
          stage: 1,
          briefing: "the briefing",
        });
        return { butler: butler.task, main: main.task };
      }),
    );
    expect(outcome.butler).toEqual({
      role: "butler",
      goal: { id: GOAL, objective: "Coupons apply once.", status: "running" },
      round: { id: ROUND, stage: 0 },
      briefing: INBOX,
    });
    expect(JSON.stringify(outcome.butler)).not.toContain("intent-1");
    // The main agent's intents are its briefing's one list: none beside it.
    expect(outcome.main).toEqual({
      role: "main",
      goal: { id: GOAL, objective: "Coupons apply once.", status: "running" },
      round: { id: ROUND, stage: 1 },
      briefing: "the briefing",
    });
  });

  test("it stays at one revision while the graph moves under it, so a call after its own stop is not refused; so does the main agent's (ST3c fix 1, RV-9)", async () => {
    const outcome = await run((store, tasks) =>
      Effect.gen(function* () {
        yield* tasks.register({
          key: `butler:${ROUND}`,
          role: "butler",
          read: butlerTask(store, {
            goalId: GOAL,
            roundId: ROUND,
            stage: 0,
            briefing: INBOX,
          }),
        });
        yield* tasks.register({
          key: `round:${ROUND}`,
          role: "main",
          read: plannerTask(store, {
            role: "main",
            goalId: GOAL,
            roundId: ROUND,
            stage: 1,
            briefing: "the briefing",
          }),
        });
        const first = {
          butler: (yield* tasks.read(`butler:${ROUND}`)).revision,
          main: (yield* tasks.read(`round:${ROUND}`)).revision,
        };
        // The graph changes outside either session's own write: an intent appears, as a
        // stopped worker's intent changes status after stop_attempt has answered.
        yield* seed(store, "intent-2");
        const write = Effect.succeed("written");
        const butler = yield* tasks.gated(`butler:${ROUND}`, write);
        const main = yield* tasks.gated(`round:${ROUND}`, write);
        return {
          first,
          butler,
          main,
          after: (yield* tasks.read(`butler:${ROUND}`)).revision,
        };
      }),
    );
    expect(outcome.first).toEqual({ butler: 1, main: 1 });
    expect(outcome.butler).toEqual({ _tag: "ran", value: "written" });
    expect(outcome.main).toEqual({ _tag: "ran", value: "written" });
    expect(outcome.after).toBe(1);
  });
});
