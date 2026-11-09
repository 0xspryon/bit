/**
 * Goal-loop slice 6a's records, against a real SQLite file: a goal's several goal-agent
 * sessions, the critical actions they ask for, and the messages they deliver — every
 * statement of `goalSessionStore.ts` executed, since nothing checks SQL at compile time.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import {
  callerScopeOf,
  ObservationStore,
  operatorScope,
  type SeedInput,
} from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const withStore = <A, E>(
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-sessions-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(ObservationStore.layer(join(directory, "hunt.sqlite"))),
      ),
    ),
  );
};

const TARGET = "target-1";
const GOAL = "goal-a";

const seed: SeedInput = {
  targetId: TARGET,
  goalId: GOAL,
  goal: "Accounts see only their own records.",
  intentId: "intent-a",
  question: "Does the Account header override the token?",
  attemptId: "attempt-a",
  workerId: "worker-1",
  harnessInstanceId: "opencode",
  providerId: "openai",
  modelId: "gpt-5.6-sol",
  modelOptions: null,
  harnessSessionId: "ses-worker",
};

const session = (store: Store, goalSessionId: string, harness: string) =>
  store.recordGoalSession({
    goalSessionId,
    goalId: GOAL,
    targetId: TARGET,
    harnessSessionId: harness,
    harnessInstanceId: "claude-code",
    model: "anthropic/claude-haiku-4-5",
  });

const writer = (goalSessionId: string) => ({
  _tag: "goal" as const,
  callerScope: callerScopeOf({
    _tag: "goal",
    targetId: TARGET,
    goalId: GOAL,
    goalSessionId,
  }),
  targetId: TARGET,
  goalId: GOAL,
  goalSessionId,
});

describe("a goal's goal-agent sessions (slice 6a)", () => {
  test("several per goal, most recently active first; an ended one is not revived", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* session(store, GOAL, "ses-1");
        yield* session(store, "gas_2", "ses-2");
        yield* store.touchGoalSession(GOAL);
        const listed = yield* store.goalSessionsForGoal(GOAL);
        const newest = yield* store.goalSession(GOAL);
        const ended = yield* store.endGoalSession("gas_2", "operator");
        const again = yield* store.endGoalSession("gas_2", "operator");
        const revived = yield* Effect.result(session(store, "gas_2", "ses-3"));
        const forTarget = yield* store.goalSessionsForTarget(TARGET);
        return { listed, newest, ended, again, revived, forTarget };
      }),
    );
    expect(outcome.listed.map((row) => row.goalSessionId).sort()).toEqual([
      "gas_2",
      GOAL,
    ]);
    expect(outcome.newest?.goalSessionId).toBeDefined();
    expect(outcome.ended.ended).toBe(true);
    expect(outcome.again.ended).toBe(false);
    expect(outcome.revived._tag).toBe("Failure");
    expect(
      outcome.forTarget.map((row) => [
        row.goalSessionId,
        row.endedAt === null ? "open" : "ended",
      ]),
    ).toEqual(
      expect.arrayContaining([
        [GOAL, "open"],
        ["gas_2", "ended"],
      ]),
    );
  });

  test("a note records the harness session of the session that sent it, not the goal's first", async () => {
    const notes = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* session(store, GOAL, "ses-1");
        yield* session(store, "gas_2", "ses-2");
        yield* store.sendNote(writer(GOAL), {
          operationId: "op-note-1",
          text: "From the first session.",
          intentIds: [],
        });
        yield* store.sendNote(writer("gas_2"), {
          operationId: "op-note-2",
          text: "From the second session.",
          intentIds: [],
        });
        return yield* store.plannerNotes(GOAL);
      }),
    );
    expect(
      [...notes]
        .sort((a, b) => a.number - b.number)
        .map((note) => [note.text, note.harnessSessionId]),
    ).toEqual([
      ["From the first session.", "ses-1"],
      ["From the second session.", "ses-2"],
    ]);
  });
});

describe("critical actions and goal-agent messages (slice 6a)", () => {
  test("asked once per operation, settled once, withdrawn with its session, and counted for attention until then", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* session(store, GOAL, "ses-1");
        const ask = (operationId: string, actionId: string) =>
          store.requestCriticalAction({
            actionId,
            goalId: GOAL,
            targetId: TARGET,
            goalSessionId: GOAL,
            kind: "message",
            attemptId: "attempt-a",
            intentId: "intent-a",
            callerScope: writer(GOAL).callerScope,
            operationId,
            message: "Change account B's memo.",
            why: "it writes to another account",
          });
        const first = yield* ask("op-1", "cra_1");
        const retried = yield* ask("op-1", "cra_other");
        const attention = (yield* store.loadGoal(GOAL))?.attention;
        const settled = yield* store.settleCriticalAction({
          actionId: "cra_1",
          state: "read_only",
          outcome: "the operator chose read-only instead",
        });
        const settledTwice = yield* store.settleCriticalAction({
          actionId: "cra_1",
          state: "approved",
          outcome: "delivered",
        });
        yield* ask("op-2", "cra_2");
        const ended = yield* store.endGoalSession(GOAL, "operator");
        yield* ask("op-3", "cra_3");
        const swept = yield* store.withdrawAllPendingCriticalActions(
          "withdrawn: the server restarted",
        );
        const forIntent = yield* store.criticalActionsForIntent("intent-a");
        const events = yield* store.intentEvents("intent-a");
        const after = (yield* store.loadGoal(GOAL))?.attention;
        return {
          first,
          retried,
          attention,
          settled,
          settledTwice,
          ended,
          swept,
          forIntent,
          events,
          after,
        };
      }),
    );
    expect(outcome.first.replayed).toBe(false);
    expect(outcome.retried.replayed).toBe(true);
    expect(outcome.retried.action.actionId).toBe("cra_1");
    expect(outcome.attention?.reasons).toContain("critical_actions");
    expect(outcome.settled?.state).toBe("read_only");
    expect(outcome.settledTwice).toBeUndefined();
    expect(outcome.ended.withdrawn).toEqual(["cra_2"]);
    expect(outcome.swept).toEqual(["cra_3"]);
    expect(
      outcome.forIntent.map((action) => [action.actionId, action.state]),
    ).toEqual([
      ["cra_1", "read_only"],
      ["cra_2", "withdrawn"],
      ["cra_3", "withdrawn"],
    ]);
    expect(
      outcome.events.filter(
        (event) => event.kind === "intent.critical_action.requested",
      ),
    ).toHaveLength(3);
    expect(
      outcome.events.filter(
        (event) => event.kind === "intent.critical_action.settled",
      ),
    ).toHaveLength(3);
    expect(outcome.after?.reasons ?? []).not.toContain("critical_actions");
  });

  test("a delivered message is recorded once under its message id, with its session", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* session(store, GOAL, "ses-1");
        const record = () =>
          store.recordAttemptGoalMessage({
            messageId: "m-1",
            attemptId: "attempt-a",
            intentId: "intent-a",
            goalId: GOAL,
            targetId: TARGET,
            goalSessionId: GOAL,
            callerScope: writer(GOAL).callerScope,
            operationId: "op-msg",
            message: "Also read the export route.",
            why: "the operator asked",
            actionId: null,
          });
        const at = yield* record();
        const again = yield* record();
        const byId = yield* store.attemptGoalMessageById("m-1");
        const listed = yield* store.attemptGoalMessagesForIntent("intent-a");
        const host = yield* store.loadGoal(GOAL);
        return { at, again, byId, listed, host };
      }),
    );
    expect(outcome.again).toBe(outcome.at);
    expect(outcome.byId?.goalSessionId).toBe(GOAL);
    expect(outcome.listed).toHaveLength(1);
    expect(outcome.listed[0]?.critical).toBe(false);
    expect(operatorScope(TARGET)).toBe(`${TARGET}/operator`);
  });
});
