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
  harnessInstanceId: "pi",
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

describe("the facts a goal-agent session was last told (F2 fix 1)", () => {
  const opened = (
    store: Store,
    harness: string,
    told?: { readonly systemPrompt: string; readonly factsRevision: number },
  ) =>
    store.recordGoalSession({
      goalSessionId: GOAL,
      goalId: GOAL,
      targetId: TARGET,
      harnessSessionId: harness,
      harnessInstanceId: "claude-code",
      model: "anthropic/claude-haiku-4-5",
      ...told,
    });
  const read = (store: Store) =>
    Effect.map(store.goalSessionById(GOAL), (row) => ({
      harness: row?.harnessSessionId,
      prompt: row?.systemPrompt,
      told: row?.factsRevision,
    }));

  test("recorded with the system prompt at a first open; a resume that names neither keeps both; a new harness session's replace both", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* opened(store, "ses-1", {
          systemPrompt: "PROMPT AT 3",
          factsRevision: 3,
        });
        const first = yield* read(store);
        // A resume: the same harness session, nothing about the prompt.
        yield* opened(store, "ses-1");
        const resumed = yield* read(store);
        // The session could not be resumed, so a new one was opened at revision 5.
        yield* opened(store, "ses-2", {
          systemPrompt: "PROMPT AT 5",
          factsRevision: 5,
        });
        return { first, resumed, fresh: yield* read(store) };
      }),
    );
    expect(outcome.first).toEqual({
      harness: "ses-1",
      prompt: "PROMPT AT 3",
      told: 3,
    });
    expect(outcome.resumed).toEqual(outcome.first);
    expect(outcome.fresh).toEqual({
      harness: "ses-2",
      prompt: "PROMPT AT 5",
      told: 5,
    });
  });

  test("a session recorded with no revision was told none; told moves it forwards only, and never touches another session", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* opened(store, "ses-1");
        yield* session(store, "gas_2", "ses-2");
        const none = yield* read(store);
        yield* store.recordGoalSessionFactsTold(GOAL, 0);
        const zero = yield* read(store);
        yield* store.recordGoalSessionFactsTold(GOAL, 4);
        const four = yield* read(store);
        // A slower message that carried an older set lands after: it changes nothing.
        yield* store.recordGoalSessionFactsTold(GOAL, 2);
        const still = yield* read(store);
        const other = yield* store.goalSessionById("gas_2");
        return { none, zero, four, still, other: other?.factsRevision };
      }),
    );
    expect(outcome.none.told).toBeNull();
    expect(outcome.zero.told).toBe(0);
    expect(outcome.four.told).toBe(4);
    expect(outcome.still.told).toBe(4);
    expect(outcome.other).toBeNull();
  });
});

describe("critical actions and goal-agent messages (slice 6a)", () => {
  test("asked once per operation, settled once, and counted for attention until then", async () => {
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
        const forIntent = yield* store.criticalActionsForIntent("intent-a");
        const events = yield* store.intentEvents("intent-a");
        const after = (yield* store.loadGoal(GOAL))?.attention;
        return {
          first,
          retried,
          attention,
          settled,
          settledTwice,
          forIntent,
          events,
          after,
        };
      }),
    );
    expect(outcome.first.replayed).toBe(false);
    expect(outcome.retried.replayed).toBe(true);
    expect(outcome.retried.action.actionId).toBe("cra_1");
    expect(outcome.attention?.reasons).toEqual([
      { kind: "critical_action", count: 1 },
    ]);
    expect(outcome.settled?.state).toBe("read_only");
    expect(outcome.settledTwice).toBeUndefined();
    expect(
      outcome.forIntent.map((action) => [action.actionId, action.state]),
    ).toEqual([["cra_1", "read_only"]]);
    // One request, carrying the intent's question for its record (bug-forge C2 fix 1).
    expect(
      outcome.events
        .filter((event) => event.kind === "intent.critical_action.requested")
        .map((event) => (event.payload as { question?: unknown }).question),
    ).toEqual(["Does the Account header override the token?"]);
    expect(
      outcome.events.filter(
        (event) => event.kind === "intent.critical_action.settled",
      ),
    ).toHaveLength(1);
    expect(outcome.after?.reasons ?? []).not.toContain("critical_actions");
  });

  test("one claim per action (fix 2, F2): a claimed row is settled only under its claim, and never also withdrawn", async () => {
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
        yield* ask("op-1", "cra_1");
        yield* ask("op-2", "cra_2");
        // Approve once claims cra_1; End session's withdrawal comes after it.
        const claimed = yield* store.claimCriticalAction("cra_1", "approving");
        const claimedAgain = yield* store.claimCriticalAction(
          "cra_1",
          "stopping",
        );
        const withdrawLost = yield* store.settleCriticalAction({
          actionId: "cra_1",
          state: "withdrawn",
          outcome: "withdrawn: the operator ended this goal-agent session",
        });
        const wrongClaim = yield* store.settleCriticalAction({
          actionId: "cra_1",
          state: "approved",
          outcome: "stopped",
          claim: "stopping",
        });
        const delivered = yield* store.settleCriticalAction({
          actionId: "cra_1",
          state: "approved",
          outcome: "delivered",
          claim: "approving",
        });
        // The other way round: a withdrawal first, then Approve's claim loses.
        const withdrawn = yield* store.settleCriticalAction({
          actionId: "cra_2",
          state: "withdrawn",
          outcome: "withdrawn: the operator ended this goal-agent session",
        });
        const claimLost = yield* store.claimCriticalAction(
          "cra_2",
          "approving",
        );
        const rows = yield* store.criticalActionsForIntent("intent-a");
        const settledEvents = (yield* store.intentEvents("intent-a")).filter(
          (event) => event.kind === "intent.critical_action.settled",
        );
        return {
          claimed,
          claimedAgain,
          withdrawLost,
          wrongClaim,
          delivered,
          withdrawn,
          claimLost,
          rows,
          settledEvents,
        };
      }),
    );
    expect(outcome.claimed?.claim).toBe("approving");
    expect(outcome.claimed?.state).toBe("pending");
    expect(outcome.claimedAgain).toBeUndefined();
    expect(outcome.withdrawLost).toBeUndefined();
    expect(outcome.wrongClaim).toBeUndefined();
    expect(outcome.delivered?.state).toBe("approved");
    expect(outcome.withdrawn?.state).toBe("withdrawn");
    expect(outcome.claimLost).toBeUndefined();
    expect(
      outcome.rows.map((row) => [
        row.actionId,
        row.state,
        row.outcome,
        row.claim,
      ]),
    ).toEqual([
      ["cra_1", "approved", "delivered", "approving"],
      [
        "cra_2",
        "withdrawn",
        "withdrawn: the operator ended this goal-agent session",
        null,
      ],
    ]);
    // Each settled once: one event apiece, never "withdrawn" after "approved".
    expect(outcome.settledEvents).toHaveLength(2);
  });

  test("an ended session asks nothing, and an operation id that sent at once asks nothing either (fix 2)", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt(seed);
        yield* session(store, GOAL, "ses-1");
        yield* session(store, "gas_2", "ses-2");
        const ask = (
          goalSessionId: string,
          operationId: string,
          actionId: string,
        ) =>
          Effect.result(
            store.requestCriticalAction({
              actionId,
              goalId: GOAL,
              targetId: TARGET,
              goalSessionId,
              kind: "message",
              attemptId: "attempt-a",
              intentId: "intent-a",
              callerScope: writer(goalSessionId).callerScope,
              operationId,
              message: "Change account B's memo.",
              why: "it writes to another account",
            }),
          );
        yield* store.recordAttemptGoalMessage({
          messageId: "m-at-once",
          attemptId: "attempt-a",
          intentId: "intent-a",
          goalId: GOAL,
          targetId: TARGET,
          goalSessionId: GOAL,
          callerScope: writer(GOAL).callerScope,
          operationId: "op-sent",
          message: "Change account B's memo.",
          why: "it writes to another account",
          actionId: null,
        });
        const afterSent = yield* ask(GOAL, "op-sent", "cra_sent");
        const receipt = yield* store.operationReceipt(
          writer(GOAL).callerScope,
          "op-sent",
        );
        const ended = yield* store.endGoalSession("gas_2", "operator");
        const inEnded = yield* ask("gas_2", "op-late", "cra_late");
        const rows = yield* store.criticalActionsForIntent("intent-a");
        return { afterSent, receipt, ended, inEnded, rows };
      }),
    );
    expect(outcome.afterSent._tag).toBe("Failure");
    expect(
      outcome.afterSent._tag === "Failure" && outcome.afterSent.failure,
    ).toMatchObject({ reason: "conflict" });
    expect(outcome.receipt.action).toBeUndefined();
    expect(outcome.receipt.message?.messageId).toBe("m-at-once");
    expect(outcome.ended.ended).toBe(true);
    expect(
      outcome.inEnded._tag === "Failure" && outcome.inEnded.failure,
    ).toMatchObject({ reason: "session_ended" });
    expect(outcome.rows).toEqual([]);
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
        const events = yield* store.intentEvents("intent-a");
        return { at, again, byId, listed, host, events };
      }),
    );
    // Its record names the intent by its question (bug-forge C2 fix 1).
    expect(
      outcome.events
        .filter((event) => event.kind === "intent.goal_message")
        .map((event) => (event.payload as { question?: unknown }).question),
    ).toEqual(["Does the Account header override the token?"]);
    expect(outcome.again).toBe(outcome.at);
    expect(outcome.byId?.goalSessionId).toBe(GOAL);
    expect(outcome.listed).toHaveLength(1);
    expect(outcome.listed[0]?.critical).toBe(false);
    expect(operatorScope(TARGET)).toBe(`${TARGET}/operator`);
  });
});
