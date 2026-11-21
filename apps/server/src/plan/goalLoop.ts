/**
 * The goal loop (goal-loop slice 6c, finished on CC instances and Pi in goal port B1): with
 * "Plan automatically" on, a running goal plans and runs by itself.
 *
 * ## Rounds (decision 1)
 *
 * A round starts by itself on whichever comes first:
 *
 * - **the heartbeat**: {@link HEARTBEAT_MS} after the goal's last round ended — however it
 *   started — or after this process started, for a goal it found running;
 * - **an intent of the goal reaching an outcome** (Completed · Positive, Inconclusive or
 *   Negative).
 *
 * Triggers close together give one round: each one waits {@link DEBOUNCE_MS} and the ones
 * that land meanwhile join it. A trigger that lands while a round of the goal runs is held,
 * and starts one round once that round has ended. Nothing starts while the goal is paused
 * or ended, and a round whose main agent cannot run — its pill names an instance that is
 * down or no longer configured — is refused by the supervisor before anything is claimed,
 * with a sentence naming the instance. The loop records that sentence on the goal (once
 * while it does not change) and tries again on its next check: the next trigger or the
 * next heartbeat, never in a loop.
 *
 * Every round says what started it: `heartbeat` or `intent_completed` (with the intents) —
 * the round's opening is chosen from that (`planSupervisor.ts`, `openingKindFor`).
 *
 * ## Dispatch (decision 3)
 *
 * While the goal runs, an **Open** intent the loop may start (`dispatchableIntents`: not
 * one its own chain left open, which waits for the operator's Resume) starts its first
 * worker exactly as Run this intent would — through {@link RunSupervisor.start}, so the
 * worker is resolved as P5/P6 resolve it (the intent's suggestion over the goal's default
 * worker, a named instance or the first configured one) and a down or removed instance is
 * refused by name, never moved elsewhere. At most "Run at most" intents of the goal are in
 * flight at once: an intent counts from its claim until its chain lets it go, so a handoff
 * summary counts. Oldest first. A refused start is recorded on the intent (once while its
 * sentence does not change) and retried on the next dispatch check; a busy folder ends the
 * check, since every other start would meet the same folder.
 *
 * A check runs when an intent becomes open, when a run lets its folder go, when an intent
 * completes, when the goal's settings or status change, on the heartbeat, and once after
 * the startup sweep. Checks of one goal run one at a time, so two racing checks never start
 * two attempts past the limit.
 *
 * ## Restart
 *
 * The timers are in memory. {@link GoalLoop.begin} is called once the startup sweep has
 * settled what a dead process left and the worker chains have been driven on: nothing the
 * loop does can start during the sweep. It arms each running goal's heartbeat from startup
 * and runs one dispatch check per goal. A round already running is the supervisor's (one per
 * goal), and an intent a resumed chain holds is claimed, so nothing starts twice.
 *
 * ## What it does not do
 *
 * It sends no message to any session: a dispatch or a round changes the graph, and a
 * session that has read its task learns of that only from its gate's refusal, or with the
 * next message bit sends it anyway (`agent/sessionTasks.ts`).
 */
import {
  Context,
  Effect,
  FiberMap,
  Layer,
  PubSub,
  Semaphore,
} from "effect";

import { FleetStore } from "../persistence/fleet";
import { TargetStores } from "../persistence/targetStores";
import { RunSupervisor } from "../run/supervisor";
import { LoopSignals, type LoopSignal } from "../run/steering";
import { PlanSupervisor } from "./planSupervisor";
import { RoundOpener } from "./roundOpener";

/** The heartbeat: ten minutes, the operator's decision (`BIT_ROUND_HEARTBEAT_MS` in tests). */
export const HEARTBEAT_MS = 600_000;

/** How long a trigger waits for others to join it: triggers close together give one round. */
export const DEBOUNCE_MS = 2_000;

/** One goal, as the loop keys it. */
const goalKey = (targetId: string, goalId: string): string =>
  `${targetId}/${goalId}`;

/** What the loop holds for one goal between a trigger and the round it starts. */
interface Pending {
  heartbeat: boolean;
  readonly intents: Set<string>;
}

/** What a goal is, as the loop reads it before acting: whether it may act at all. */
interface GoalState {
  readonly eligible: boolean;
  /** Ended, or gone: its heartbeat is disarmed rather than left checking it. */
  readonly ended: boolean;
  readonly maxConcurrent: number;
}

export class GoalLoop extends Context.Service<
  GoalLoop,
  {
    /**
     * Starts the loop: called once, after the startup sweep. Until then signals are only
     * queued, so nothing starts during the sweep.
     */
    readonly begin: Effect.Effect<void>;
    /** The goals whose heartbeat is armed, as `target/goal` keys (for tests and logs). */
    readonly armed: Effect.Effect<readonly string[]>;
  }
>()("bit/plan/GoalLoop") {
  /** A process that runs no loop: `begin` does nothing. */
  static readonly none = Layer.succeed(
    GoalLoop,
    GoalLoop.of({ begin: Effect.void, armed: Effect.succeed([]) }),
  );

  static readonly layer = (options?: {
    readonly heartbeatMs?: number | undefined;
    readonly debounceMs?: number | undefined;
    /** Where a target with no folder of its own runs, as Run this intent uses. */
    readonly workspaceRoot?: string | undefined;
  }): Layer.Layer<
    GoalLoop,
    never,
    | LoopSignals
    | RoundOpener
    | PlanSupervisor
    | RunSupervisor
    | TargetStores
    | FleetStore
  > =>
    Layer.effect(
      GoalLoop,
      Effect.gen(function* () {
        const heartbeatMs = options?.heartbeatMs ?? HEARTBEAT_MS;
        const debounceMs = options?.debounceMs ?? DEBOUNCE_MS;
        const signals = yield* LoopSignals;
        const opener = yield* RoundOpener;
        const planner = yield* PlanSupervisor;
        const runs = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const fleet = yield* FleetStore;

        /** Subscribed now, so no signal is lost before `begin`; taken only after it. */
        const subscription = yield* PubSub.subscribe(signals.published);
        /** This layer's scope: every fiber the loop forks lives as long as it. */
        const layerScope = yield* Effect.scope;
        const heartbeats = yield* FiberMap.make<string, void, never>();
        const debounces = yield* FiberMap.make<string, void, never>();
        const pending = new Map<string, Pending>();
        const dispatchLocks = new Map<string, Semaphore.Semaphore>();
        /** The last refusal recorded per round key or intent: recorded again only if it changed. */
        const lastRefusal = new Map<string, string>();
        let begun = false;

        const dispatchLock = (key: string): Semaphore.Semaphore => {
          const held = dispatchLocks.get(key);
          if (held !== undefined) return held;
          const made = Semaphore.makeUnsafe(1);
          dispatchLocks.set(key, made);
          return made;
        };

        /** Whether the goal may plan and run by itself now, and its "Run at most". */
        const goalState = (targetId: string, goalId: string) =>
          Effect.scoped(
            Effect.flatMap(stores.open(targetId), (store) =>
              Effect.gen(function* () {
                const goal = yield* store.loadGoal(goalId);
                if (goal === undefined || goal.status !== "running")
                  return {
                    eligible: false,
                    ended: goal === undefined || goal.status !== "paused",
                    maxConcurrent: 0,
                  } satisfies GoalState;
                const stored = yield* store.goalSettings(goalId);
                return {
                  eligible: stored.settings.planAutomatically,
                  ended: false,
                  maxConcurrent: Math.max(
                    0,
                    Math.floor(stored.settings.maxConcurrent),
                  ),
                } satisfies GoalState;
              }),
            ),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.as(
                Effect.logWarning(
                  "the goal loop could not read a goal; it does nothing for it until the next check",
                  { targetId, goalId, cause },
                ),
                {
                  eligible: false,
                  ended: false,
                  maxConcurrent: 0,
                } satisfies GoalState,
              ),
            ),
          );

        /** Records a refusal once while its sentence stays the same. */
        const recordRefusal = (input: {
          readonly targetId: string;
          readonly goalId: string;
          readonly intentId?: string | undefined;
          readonly trigger?: string | undefined;
          readonly reason: string;
          readonly detail: string;
        }) => {
          const key =
            input.intentId === undefined
              ? `round:${goalKey(input.targetId, input.goalId)}`
              : `intent:${input.targetId}/${input.intentId}`;
          if (lastRefusal.get(key) === input.detail) return Effect.void;
          lastRefusal.set(key, input.detail);
          return Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              store.recordLoopRefusal(input),
            ),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "the goal loop could not record why it could not start something",
                { ...input, cause },
              ),
            ),
          );
        };

        /* ── Rounds ─────────────────────────────────────────────────────────── */

        /**
         * Arms (or re-arms) one goal's heartbeat from now: a fiber that, every interval,
         * adds a heartbeat trigger and runs a dispatch check. Re-arming replaces it, which
         * is how "measured from the round's end" holds.
         */
        const arm = (targetId: string, goalId: string) =>
          Effect.asVoid(
            FiberMap.run(
              heartbeats,
              goalKey(targetId, goalId),
              Effect.forever(
                Effect.andThen(
                  Effect.sleep(heartbeatMs),
                  Effect.andThen(
                    trigger(targetId, goalId, { heartbeat: true }),
                    checkDispatch(targetId, goalId),
                  ),
                ),
              ),
            ),
          );

        const disarm = (targetId: string, goalId: string) =>
          FiberMap.remove(heartbeats, goalKey(targetId, goalId));

        /**
         * Holds a trigger for the goal and makes sure one debounced fire is on its way. A
         * fire already waiting picks it up; one already firing leaves it to the round's end.
         */
        const trigger = (
          targetId: string,
          goalId: string,
          what: { readonly heartbeat?: boolean; readonly intentId?: string },
        ): Effect.Effect<void> =>
          Effect.suspend(() => {
            const key = goalKey(targetId, goalId);
            const held = pending.get(key) ?? {
              heartbeat: false,
              intents: new Set<string>(),
            };
            if (what.heartbeat === true) held.heartbeat = true;
            if (what.intentId !== undefined) held.intents.add(what.intentId);
            pending.set(key, held);
            return schedule(targetId, goalId);
          });

        /** One debounced fire per goal at a time. */
        const schedule = (targetId: string, goalId: string) =>
          Effect.asVoid(
            FiberMap.run(
              debounces,
              goalKey(targetId, goalId),
              Effect.andThen(Effect.sleep(debounceMs), fire(targetId, goalId)),
              { onlyIfMissing: true },
            ),
          );

        /**
         * Starts the one round the held triggers ask for, if the goal may have one now.
         * A round of the goal already running keeps them for its end.
         */
        const fire = (targetId: string, goalId: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            const key = goalKey(targetId, goalId);
            const held = pending.get(key);
            if (held === undefined) return;
            const state = yield* goalState(targetId, goalId);
            if (!state.eligible) {
              // Paused, ended or not planning by itself: the triggers are dropped, not held.
              pending.delete(key);
              if (state.ended) yield* disarm(targetId, goalId);
              return;
            }
            const rounds = yield* planner.running;
            if (rounds.some((round) => round.goalId === goalId)) {
              yield* Effect.logDebug(
                "a goal loop trigger arrived while a round of its goal runs; it starts one round after that one ends",
                { targetId, goalId },
              );
              return;
            }
            pending.delete(key);
            const intentIds = [...held.intents];
            const startedBy =
              intentIds.length > 0
                ? ("intent_completed" as const)
                : ("heartbeat" as const);
            const opened = yield* Effect.result(
              opener.open({
                targetId,
                goalId,
                trigger: { startedBy, intentIds },
              }),
            );
            if (opened._tag === "Success") {
              lastRefusal.delete(`round:${key}`);
              yield* Effect.logInfo("the goal loop started a planner round", {
                targetId,
                goalId,
                roundId: opened.success.roundId,
                startedBy,
                intentIds,
              });
              return;
            }
            const failure = opened.failure;
            const reason =
              failure._tag === "PlanRefused" ? failure.reason : failure._tag;
            // bit's sentence, which names a down or removed instance.
            const detail =
              failure._tag === "PlanRefused" ? failure.detail : failure.message;
            if (failure._tag === "PlanRefused" && reason === "goal_busy") {
              // A round began between the check and the open (an operator's Plan next):
              // its end starts the one round these triggers ask for.
              const again = pending.get(key) ?? {
                heartbeat: false,
                intents: new Set<string>(),
              };
              if (held.heartbeat) again.heartbeat = true;
              for (const intentId of intentIds) again.intents.add(intentId);
              pending.set(key, again);
              return;
            }
            yield* Effect.logWarning(
              "the goal loop could not start a planner round; it tries again on its next check",
              { targetId, goalId, startedBy, reason, detail },
            );
            yield* recordRefusal({
              targetId,
              goalId,
              trigger: startedBy,
              reason,
              detail,
            });
            // The next check: the heartbeat from now, or the next trigger.
            yield* arm(targetId, goalId);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("a goal loop round check failed", {
                targetId,
                goalId,
                cause,
              }),
            ),
          );

        /* ── Dispatch ───────────────────────────────────────────────────────── */

        /** The intents of the goal in flight: claimed in the store, or held by this process. */
        const inFlight = (targetId: string, goalId: string) =>
          Effect.gen(function* () {
            const claimed = yield* Effect.scoped(
              Effect.flatMap(stores.open(targetId), (store) =>
                store.intentsForGoal(goalId),
              ),
            );
            const ids = new Set(
              claimed
                .filter((intent) => intent.status === "claimed")
                .map((intent) => intent.intentId),
            );
            for (const run of yield* runs.active)
              if (run.targetId === targetId && run.goalId === goalId)
                ids.add(run.intentId);
            return ids;
          });

        /**
         * One dispatch check: starts the goal's oldest waiting intents until "Run at most" are
         * in flight. One check per goal at a time.
         */
        const checkDispatch = (
          targetId: string,
          goalId: string,
        ): Effect.Effect<void> =>
          dispatchLock(goalKey(targetId, goalId))
            .withPermit(
              Effect.gen(function* () {
                if (!begun) return;
                const state = yield* goalState(targetId, goalId);
                if (!state.eligible) return;
                const busy = yield* inFlight(targetId, goalId);
                let slots = state.maxConcurrent - busy.size;
                if (slots <= 0) return;
                const waiting = yield* Effect.scoped(
                  Effect.flatMap(stores.open(targetId), (store) =>
                    store.dispatchableIntents(goalId),
                  ),
                );
                const row = yield* fleet.target(targetId);
                if (row === undefined) return;
                for (const { intentId } of waiting) {
                  if (slots <= 0) return;
                  if (busy.has(intentId)) continue;
                  const started = yield* Effect.result(
                    runs.start({
                      targetId,
                      intentId,
                      workspace:
                        row.workspacePath ?? options?.workspaceRoot ?? "",
                      title: `bit: ${row.name}`,
                      startedAutomatically: true,
                    }),
                  );
                  if (started._tag === "Success") {
                    slots -= 1;
                    busy.add(intentId);
                    lastRefusal.delete(`intent:${targetId}/${intentId}`);
                    yield* Effect.logInfo(
                      "the goal loop started an intent's first worker",
                      {
                        targetId,
                        goalId,
                        intentId,
                        attemptId: started.success.attemptId,
                      },
                    );
                    continue;
                  }
                  const refusal = started.failure;
                  yield* Effect.logInfo(
                    "the goal loop could not start an intent; it tries again on its next check",
                    {
                      targetId,
                      goalId,
                      intentId,
                      reason: refusal.reason,
                      detail: refusal.detail,
                    },
                  );
                  // Claimed meanwhile (an operator's Run): nothing to record.
                  if (refusal.reason === "intent_not_open") continue;
                  yield* recordRefusal({
                    targetId,
                    goalId,
                    intentId,
                    reason: refusal.reason,
                    detail: refusal.detail,
                  });
                  // Every other start would meet the same folder.
                  if (refusal.reason === "workspace_busy") return;
                }
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logError("a goal loop dispatch check failed", {
                  targetId,
                  goalId,
                  cause,
                }),
              ),
            );

        /* ── Signals ────────────────────────────────────────────────────────── */

        /** Re-reads the goal after a change of settings or status: arms or disarms. */
        const reconsider = (targetId: string, goalId: string) =>
          Effect.gen(function* () {
            const state = yield* goalState(targetId, goalId);
            const rounds = yield* planner.running;
            if (!state.eligible) {
              yield* disarm(targetId, goalId);
              pending.delete(goalKey(targetId, goalId));
              return;
            }
            const armed = yield* FiberMap.has(
              heartbeats,
              goalKey(targetId, goalId),
            );
            if (!armed && !rounds.some((round) => round.goalId === goalId))
              yield* arm(targetId, goalId);
          });

        const handle = (signal: LoopSignal): Effect.Effect<void> => {
          const { targetId, goalId } = signal;
          switch (signal._tag) {
            case "roundStarted":
              // The heartbeat counts from this round's end, not from before it.
              return disarm(targetId, goalId);
            case "roundEnded":
              return Effect.gen(function* () {
                const state = yield* goalState(targetId, goalId);
                if (!state.eligible) {
                  pending.delete(goalKey(targetId, goalId));
                  return;
                }
                yield* arm(targetId, goalId);
                if (pending.has(goalKey(targetId, goalId)))
                  yield* schedule(targetId, goalId);
                yield* checkDispatch(targetId, goalId);
              });
            case "intentCompleted":
              return Effect.andThen(
                trigger(targetId, goalId, { intentId: signal.intentId }),
                forkDispatch(targetId, goalId),
              );
            case "runEnded":
            case "intentOpened":
              return forkDispatch(targetId, goalId);
            case "goalChanged":
              return Effect.andThen(
                reconsider(targetId, goalId),
                forkDispatch(targetId, goalId),
              );
          }
        };

        /** A dispatch check off the signal fiber, so a slow start holds no other signal. */
        const forkDispatch = (targetId: string, goalId: string) =>
          Effect.asVoid(
            Effect.forkIn(checkDispatch(targetId, goalId), layerScope),
          );

        const begin = Effect.gen(function* () {
          if (begun) return;
          begun = true;
          const targets = yield* fleet
            .targets()
            .pipe(Effect.orElseSucceed(() => []));
          let goals = 0;
          for (const row of targets) {
            if (row.archivedAt !== undefined) continue;
            const running = yield* Effect.scoped(
              Effect.flatMap(stores.open(row.targetId), (store) =>
                store.runningGoals(),
              ),
            ).pipe(Effect.orElseSucceed(() => [] as readonly string[]));
            for (const goalId of running) {
              const state = yield* goalState(row.targetId, goalId);
              if (!state.eligible) continue;
              goals += 1;
              // Re-armed from startup (decision 1): the last round's end died with the
              // process that saw it.
              yield* arm(row.targetId, goalId);
              yield* forkDispatch(row.targetId, goalId);
            }
          }
          yield* Effect.logInfo(
            "the goal loop is running: heartbeats armed from startup",
            { goals, heartbeatMs },
          );
          // Signals queued since this layer was built are taken from here on.
          yield* Effect.forkIn(
            Effect.forever(
              Effect.flatMap(PubSub.take(subscription), (signal) =>
                handle(signal).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("the goal loop could not act on a signal", {
                      signal: signal._tag,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
            layerScope,
          );
        });

        return GoalLoop.of({
          begin,
          armed: Effect.sync(() => Array.from(heartbeats, ([key]) => key)),
        });
      }),
    );
}
