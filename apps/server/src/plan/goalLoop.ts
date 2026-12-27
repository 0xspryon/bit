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
 * refused by name, never moved elsewhere. Two caps hold at once: at most the goal's "Run at
 * most" of its intents, and at most the target's "Run at most (whole target)" across all its
 * goals (goal port W1). An intent counts from its claim until its chain lets it go, so a
 * handoff summary counts. A refused start is recorded
 * on the intent (once while its sentence does not change) and retried on the next check; a
 * start refused because the target filled meanwhile (`target_at_capacity`, an operator's Run)
 * ends the check unrecorded: the intent is only waiting.
 *
 * **Which intent goes next** (round intentorder). Between goals: a free slot is the turn of
 * the goal whose waiting intent is the oldest. Within it: the first of that goal's run order
 * (`dispatchableIntents`) — what its pause held, then the list its planner saved with
 * `set_intent_order`, then the rest oldest first. Each check reads the order again, and
 * nothing waits for a round: when an intent ends, the next one starts by the order saved
 * last. An intent whose start is refused passes, and the goal's next turn takes the one
 * behind it.
 *
 * A list moves a goal's own intents about and nothing else: when an intent starts on the turn
 * another one of its goal earned, the two swap turns (`swapTurns`). So the target's slots go
 * round its goals exactly as they would with no list saved. Without the one half, an old
 * intent ordered last would keep its goal at the front of the target's queue for as long as it
 * waited; without the other, a started one given back would lose its goal's place.
 *
 * **A check is per target** (goal port W1, B1 review L2): it walks every goal of the target,
 * since they share its cap. It runs when an intent becomes open, when a run of the target
 * ends, when an intent completes, when a goal's settings or status or the target's cap
 * change, when a start that never ran gives its place back (goal port D1), on a heartbeat,
 * when a round ends, once after the startup sweep — and on the wake retry timer, while a
 * parked worker's wake could not start (F6c fix 1, L2; `WAKE_RETRY_MS`). Each runs in a
 * fiber of its own in the loop's scope — never inline in a heartbeat or a signal's fiber
 * (B1 review L3) — and one target's checks never overlap: a check asked for while one runs
 * makes that one run once more, so two racing checks never start two attempts past a cap.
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
import { Context, Effect, FiberMap, Layer, Option, PubSub } from "effect";

import { FleetStore } from "../persistence/fleet";
import type { WaitingIntent } from "../persistence/goalLoopStore";
import { TargetStores } from "../persistence/targetStores";
import { RunSupervisor } from "../run/supervisor";
import { LoopSignals, type LoopSignal } from "../run/steering";
import { PlanSupervisor } from "./planSupervisor";
import { RoundOpener } from "./roundOpener";
import { YoloMode } from "./yoloMode";
import { GoalLoopMonitor } from "../errors/goalLoopMonitor";

/** The heartbeat: ten minutes, the operator's decision (`BIT_ROUND_HEARTBEAT_MS` in tests). */
export const HEARTBEAT_MS = 600_000;

/** How long a trigger waits for others to join it: triggers close together give one round. */
export const DEBOUNCE_MS = 2_000;

/**
 * How soon a wake that could not start is tried again (F6c fix 1, L2), and the longest it
 * waits between two tries: the delay doubles from the first to the second while the wake
 * keeps waiting. A timer of its own, per target — not the heartbeat, which only a goal
 * that plans by itself has.
 *
 * Five minutes at the longest, not one: a try that reaches the harness and fails there
 * leaves a failed attempt row on the intent, as any start does, so an outage of an hour
 * writes about a dozen rows after the first few, not sixty. Any other check of the target
 * — a run ending, a goal resumed — still tries the wake at once.
 */
export const WAKE_RETRY_MS = 5_000;
export const WAKE_RETRY_MAX_MS = 300_000;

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
  /** It plans and runs by itself: running, with Plan automatically on. */
  readonly eligible: boolean;
  /**
   * It runs, whatever Plan automatically says (bug-forge B fix 1, review 1 M2): the intents
   * its pause held are resumed on Resume, since resuming them undoes the pause rather than
   * plans anything. Plan automatically governs only never-started intents and new rounds.
   */
  readonly running: boolean;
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
    /** The wake retry's first and longest delay ({@link WAKE_RETRY_MS}), for tests. */
    readonly wakeRetryMs?: number | undefined;
    readonly wakeRetryMaxMs?: number | undefined;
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
        const wakeRetryMs = options?.wakeRetryMs ?? WAKE_RETRY_MS;
        const wakeRetryMaxMs = Math.max(
          wakeRetryMs,
          options?.wakeRetryMaxMs ?? WAKE_RETRY_MAX_MS,
        );
        const signals = yield* LoopSignals;
        const opener = yield* RoundOpener;
        const planner = yield* PlanSupervisor;
        const runs = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const fleet = yield* FleetStore;
        /** YOLO mode (round yolo1): optional, as a suite without a harness builds none. */
        const yolo = yield* Effect.serviceOption(YoloMode);
        /** The `goal-loop` cron monitor (`errors/goalLoopMonitor.ts`); a no-op without a DSN. */
        const monitor = yield* GoalLoopMonitor;

        /** Subscribed now, so no signal is lost before `begin`; taken only after it. */
        const subscription = yield* PubSub.subscribe(signals.published);
        /** This layer's scope: every fiber the loop forks lives as long as it. */
        const layerScope = yield* Effect.scope;
        const heartbeats = yield* FiberMap.make<string, void, never>();
        const debounces = yield* FiberMap.make<string, void, never>();
        /** A target's wake retry timer, and the delay its next arming takes (L2). */
        const wakeRetries = yield* FiberMap.make<string, void, never>();
        const wakeRetryDelay = new Map<string, number>();
        const pending = new Map<string, Pending>();
        /**
         * The target whose dispatch check is running, and whether another was asked for
         * meanwhile (goal port W1): one runner per target, which runs once more for every
         * request that landed while it ran.
         */
        const checks = new Map<string, { again: boolean }>();
        /** The last refusal recorded per round key or intent: recorded again only if it changed. */
        const lastRefusal = new Map<string, string>();
        let begun = false;

        /** Whether the goal may plan and run by itself now, and its "Run at most". */
        const goalState = (targetId: string, goalId: string) =>
          Effect.scoped(
            Effect.flatMap(stores.open(targetId), (store) =>
              Effect.gen(function* () {
                const goal = yield* store.loadGoal(goalId);
                if (goal === undefined || goal.status !== "running")
                  return {
                    eligible: false,
                    running: false,
                    ended: goal === undefined || goal.status !== "paused",
                    maxConcurrent: 0,
                  } satisfies GoalState;
                const stored = yield* store.goalSettings(goalId);
                return {
                  eligible: stored.settings.planAutomatically,
                  running: true,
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
                  running: false,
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
         * adds a heartbeat trigger and asks for a dispatch check of the goal's target. The
         * check runs in a fiber of its own (B1 review L3): the round this heartbeat starts
         * re-arms — interrupts — this fiber about two seconds later. Re-arming replaces it,
         * which is how "measured from the round's end" holds.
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
                    Effect.andThen(
                      requestCheck(targetId),
                      // A tick that ran; a round check that fails marks its window `error`.
                      monitor.recordTick("ok"),
                    ),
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
              Effect.andThen(
                Effect.logError("a goal loop round check failed", {
                  targetId,
                  goalId,
                  cause,
                }),
                // The `goal-loop` monitor's window goes `error` (design §6).
                monitor.recordTick("error"),
              ),
            ),
          );

        /* ── Dispatch ───────────────────────────────────────────────────────── */

        /**
         * The intents of the target in flight, per goal and in all: claimed in the store, or
         * held by this process (a start, a run, a handoff summary).
         */
        const inFlight = (targetId: string) =>
          Effect.gen(function* () {
            const claimed = yield* Effect.scoped(
              Effect.flatMap(stores.open(targetId), (store) =>
                store.claimedIntents(),
              ),
            );
            const byGoal = new Map<string, Set<string>>();
            const all = new Set<string>();
            const add = (goalId: string, intentId: string) => {
              all.add(intentId);
              const held = byGoal.get(goalId) ?? new Set<string>();
              held.add(intentId);
              byGoal.set(goalId, held);
            };
            for (const intent of claimed) add(intent.goalId, intent.intentId);
            for (const run of yield* runs.active)
              if (run.targetId === targetId) add(run.goalId, run.intentId);
            return { byGoal, all };
          });

        /**
         * One dispatch check of a target: starts the oldest waiting intents of its goals
         * until a goal's "Run at most" or the target's "Run at most (whole target)" is
         * reached.
         */
        const checkTarget = (targetId: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (!begun) return;
            const row = yield* fleet.target(targetId);
            if (row === undefined || row.archivedAt !== undefined) return;
            const read = yield* Effect.scoped(
              Effect.flatMap(stores.open(targetId), (store) =>
                Effect.all({
                  goals: store.runningGoals(),
                  limit: store.targetRunLimit(targetId),
                }),
              ),
            );
            const caps = new Map<string, number>();
            /** Running goals planned by hand: only what their pause held is resumed. */
            const heldOnly = new Set<string>();
            for (const goalId of read.goals) {
              const state = yield* goalState(targetId, goalId);
              if (!state.running) continue;
              caps.set(goalId, state.maxConcurrent);
              if (!state.eligible) heldOnly.add(goalId);
            }
            // A check that tries no wake — no goal runs, or no place under the target's
            // "Run at most" is free — drops the wake retry's timer and its doubled delay
            // (F6c review 2, R2-n3): resuming the goal, or the run that frees a place, asks
            // for the check, and the next wake that must wait starts again from the first
            // delay, not from where an earlier wait left it.
            if (caps.size === 0) return yield* retryWakes(targetId, false);
            const busy = yield* inFlight(targetId);
            let targetSlots = read.limit.maxConcurrent - busy.all.size;
            if (targetSlots <= 0) return yield* retryWakes(targetId, false);
            const goalSlots = new Map<string, number>();
            for (const [goalId, cap] of caps)
              goalSlots.set(goalId, cap - (busy.byGoal.get(goalId)?.size ?? 0));
            const placed = {
              targetId,
              workspace: row.workspacePath ?? options?.workspaceRoot ?? "",
              targetFolder: row.workspacePath !== undefined,
              title: `bit: ${row.name}`,
            };
            /*
             * Verdicts owed to parked workers go first (findings loop F6c): a wake takes a
             * place under both caps like any start, and is tried ahead of every fresh
             * intent — a worker that already found something is not left waiting behind new
             * work. Whatever Plan automatically says: it finishes work the goal already
             * did. A paused goal has no places, so its wakes wait until it runs again.
             * A wake with no place free ends the check: nothing fresh overtakes it.
             */
            const due = yield* Effect.scoped(
              Effect.flatMap(stores.open(targetId), (store) =>
                store.wakesDue(),
              ),
            );
            const woken = new Set<string>();
            /** A wake that could not start, though it had a place: tried again (L2). */
            let wakeWaits = false;
            const room = yield* Effect.gen(function* () {
              for (const wake of due) {
                if (woken.has(wake.intentId)) continue;
                woken.add(wake.intentId);
                if (targetSlots <= 0) return false;
                // No place under its goal's cap — or no goal that runs: a paused goal has
                // no places at all.
                if ((goalSlots.get(wake.goalId) ?? 0) <= 0) continue;
                const outcome = yield* runs.wake({
                  ...placed,
                  intentId: wake.intentId,
                });
                yield* Effect.logInfo(
                  "the goal loop delivered a parked worker's verdict",
                  {
                    targetId,
                    goalId: wake.goalId,
                    intentId: wake.intentId,
                    reportId: wake.reportId,
                    outcome,
                  },
                );
                if (outcome === "no_place") return false;
                if (outcome === "waiting") wakeWaits = true;
                if (outcome !== "woken") continue;
                targetSlots -= 1;
                goalSlots.set(
                  wake.goalId,
                  (goalSlots.get(wake.goalId) ?? 0) - 1,
                );
                busy.all.add(wake.intentId);
              }
              return true;
            });
            yield* retryWakes(targetId, wakeWaits);
            if (!room || targetSlots <= 0) return;
            /** Each goal's waiting intents in the order it starts them. */
            const lines = new Map<string, WaitingIntent[]>();
            /** Every waiting intent's turn, and whose it is now. */
            const turns: { goalId: string; at: number; owner: string }[] = [];
            for (const [goalId] of caps) {
              const slots = goalSlots.get(goalId) ?? 0;
              if (slots <= 0) continue;
              const intents = yield* Effect.scoped(
                Effect.flatMap(stores.open(targetId), (store) =>
                  store.dispatchableIntents(goalId),
                ),
              );
              const line = intents.filter(
                (intent) =>
                  !busy.all.has(intent.intentId) &&
                  (!heldOnly.has(goalId) || intent.resume !== undefined),
              );
              lines.set(goalId, line);
              for (const intent of line)
                turns.push({
                  goalId,
                  at: intent.turnAt,
                  owner: intent.intentId,
                });
            }
            // The goals' turns at the cap they share, oldest waiting intent first; each
            // turn starts its goal's next intent in that goal's own run order.
            turns.sort((a, b) => a.at - b.at || a.owner.localeCompare(b.owner));
            for (const turn of turns) {
              if (targetSlots <= 0) return;
              const { goalId } = turn;
              if ((goalSlots.get(goalId) ?? 0) <= 0) continue;
              const next = lines.get(goalId)?.shift();
              if (next === undefined) continue;
              const { intentId, resume } = next;
              const placement = {
                ...placed,
                intentId,
                startedAutomatically: true,
              };
              // An intent its goal's pause held (slice 6d) resumes where its chain was, with
              // the "Resume after pause" brief about the attempt the pause stopped at.
              const started = yield* Effect.result(
                resume === undefined
                  ? runs.start(placement)
                  : runs.resume({
                      ...placement,
                      fromAttemptId: resume.resumeFrom,
                      workerIndex: resume.workerIndex,
                    }),
              );
              if (started._tag === "Success") {
                targetSlots -= 1;
                goalSlots.set(goalId, (goalSlots.get(goalId) ?? 0) - 1);
                busy.all.add(intentId);
                lastRefusal.delete(`intent:${targetId}/${intentId}`);
                // Started on another's turn: the two swap theirs.
                const { owner } = turn;
                const own = turns.find((each) => each.owner === intentId);
                if (own !== undefined && own !== turn) {
                  own.owner = owner;
                  turn.owner = intentId;
                  yield* Effect.scoped(
                    Effect.flatMap(stores.open(targetId), (store) =>
                      store.swapTurns(
                        { intentId, turnAt: turn.at },
                        { intentId: owner, turnAt: own.at },
                      ),
                    ),
                  );
                }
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
              // The target filled meanwhile (an operator's Run): the intent only waits, and
              // the end of a run asks for the next check.
              if (refusal.reason === "target_at_capacity") return;
              // Claimed meanwhile (an operator's Run), or stopped by the operator while it
              // started (goal port G1, D1 review M1): nothing to record. A stopped start
              // paused its intent, and the loop never restarts a paused intent, so a
              // "could not start it … tries again" record would be false.
              if (
                refusal.reason === "intent_not_open" ||
                refusal.reason === "stopped"
              ) {
                yield* Effect.logInfo(
                  "the goal loop's start of an intent did not go ahead",
                  { targetId, goalId, intentId, reason: refusal.reason },
                );
                continue;
              }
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
              yield* recordRefusal({
                targetId,
                goalId,
                intentId,
                reason: refusal.reason,
                detail: refusal.detail,
              });
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("a goal loop dispatch check failed", {
                targetId,
                cause,
              }),
            ),
          );

        /**
         * Arms a target's wake retry, or clears it (F6c fix 1, L2). A wake answered
         * `waiting` had a place and still could not start — its harness did not answer,
         * the store could not be read, its chain was busy — and nothing else may ever ask
         * for this target's check again: a goal planned by hand has no heartbeat. So the
         * check is asked for again after a delay that doubles up to the longest one, for
         * as long as a wake waits. A place that is missing is not retried here: the run
         * that frees it asks for the check.
         */
        const retryWakes = (targetId: string, waiting: boolean) =>
          Effect.suspend(() => {
            if (!waiting) {
              wakeRetryDelay.delete(targetId);
              return FiberMap.remove(wakeRetries, targetId);
            }
            const delay = wakeRetryDelay.get(targetId) ?? wakeRetryMs;
            wakeRetryDelay.set(targetId, Math.min(delay * 2, wakeRetryMaxMs));
            return Effect.asVoid(
              FiberMap.run(
                wakeRetries,
                targetId,
                Effect.andThen(Effect.sleep(delay), requestCheck(targetId)),
              ),
            );
          });

        /**
         * Asks for a dispatch check of a target, in a fiber of its own in the loop's scope
         * (B1 review L3): never inline in a heartbeat or a signal's fiber. One runner per
         * target; a request while it runs makes it run once more, so a change it may have
         * read too early is never missed.
         */
        const requestCheck = (targetId: string): Effect.Effect<void> =>
          Effect.suspend(() => {
            const held = checks.get(targetId);
            if (held !== undefined) {
              held.again = true;
              return Effect.void;
            }
            const entry = { again: false };
            checks.set(targetId, entry);
            const runner = Effect.gen(function* () {
              for (;;) {
                yield* checkTarget(targetId);
                const more = yield* Effect.sync(() => {
                  if (!entry.again) {
                    checks.delete(targetId);
                    return false;
                  }
                  entry.again = false;
                  return true;
                });
                if (!more) return;
              }
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (checks.get(targetId) === entry) checks.delete(targetId);
                }),
              ),
            );
            return Effect.asVoid(Effect.forkIn(runner, layerScope));
          });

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

        /**
         * What YOLO mode does for a goal by itself (round yolo1), off the signal fiber: one
         * more try for what could not be checked, and the round it begins with.
         */
        const forYolo = (targetId: string, goalId: string) =>
          Option.isNone(yolo)
            ? Effect.void
            : Effect.asVoid(
                Effect.forkIn(
                  Effect.andThen(
                    yolo.value.checkWaiting({ targetId, goalId }),
                    openYoloRound(targetId, goalId),
                  ),
                  layerScope,
                ),
              );

        const handle = (signal: LoopSignal): Effect.Effect<void> => {
          const { targetId, goalId } = signal;
          switch (signal._tag) {
            case "roundStarted":
              // The heartbeat counts from this round's end, not from before it.
              return disarm(targetId, goalId);
            case "roundEnded":
              return Effect.gen(function* () {
                // YOLO mode went on while this round ran: its own begins now.
                yield* forYolo(targetId, goalId);
                const state = yield* goalState(targetId, goalId);
                if (!state.eligible) {
                  pending.delete(goalKey(targetId, goalId));
                  return;
                }
                yield* arm(targetId, goalId);
                if (pending.has(goalKey(targetId, goalId)))
                  yield* schedule(targetId, goalId);
                // Off the signal fiber (B1 review L3), like every other signal's check.
                yield* requestCheck(targetId);
              });
            case "intentCompleted":
              return Effect.andThen(
                trigger(targetId, goalId, { intentId: signal.intentId }),
                requestCheck(targetId),
              );
            // A run of the target ended: every goal of it may have room now (B1 review L2).
            // A start that never ran gave its place back (goal port D1, W1 review L1).
            case "runEnded":
            case "placeFreed":
            case "intentOpened":
              return requestCheck(targetId);
            case "goalChanged":
              return Effect.andThen(
                reconsider(targetId, goalId),
                Effect.andThen(
                  requestCheck(targetId),
                  forYolo(targetId, goalId),
                ),
              );
            case "yoloTurnedOn":
              return forYolo(targetId, goalId);
            // The first Start of a goal that had never run (bug-forge B): its first round
            // opens now, in a fiber of its own, rather than at the heartbeat.
            case "goalStarted":
              return Effect.asVoid(
                Effect.forkIn(
                  Effect.andThen(
                    openFirstRound(targetId, goalId),
                    // In YOLO mode whatever Plan automatically says.
                    openYoloRound(targetId, goalId),
                  ),
                  layerScope,
                ),
              );
            // A positive of the intent was checked or decided (findings loop F4): an intent
            // it held open is driven on by its chain — in a fiber of its own, since a chain
            // step may start the next worker — whatever Plan automatically says: this ends
            // work the goal already did, it plans nothing.
            case "triageSettled":
              return Effect.asVoid(
                Effect.forkIn(
                  Effect.gen(function* () {
                    const row = yield* fleet.target(targetId);
                    if (row === undefined) return;
                    yield* runs.afterTriage({
                      targetId,
                      intentId: signal.intentId,
                      workspace:
                        row.workspacePath ?? options?.workspaceRoot ?? "",
                      targetFolder: row.workspacePath !== undefined,
                      title: `bit: ${row.name}`,
                    });
                    yield* requestCheck(targetId);
                    // One that could not be checked, in a goal in YOLO mode.
                    yield* forYolo(targetId, goalId);
                  }).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logError(
                        "an intent held open by triage could not be driven on",
                        { targetId, intentId: signal.intentId, cause },
                      ),
                    ),
                  ),
                  layerScope,
                ),
              );
          }
        };

        /**
         * Opens a goal's first round at its first Start (bug-forge B, phase A review), when
         * it plans by itself and no round of it runs: opened as the operator's Plan next is
         * — the Start is the operator's — so it carries no heartbeat opening and never counts
         * toward Not met. A refusal is recorded like any round the loop could not start, and
         * the heartbeat stays the next try.
         */
        const openFirstRound = (
          targetId: string,
          goalId: string,
        ): Effect.Effect<void> =>
          Effect.gen(function* () {
            const state = yield* goalState(targetId, goalId);
            if (!state.eligible) return;
            yield* openNow(targetId, goalId, "at its first Start");
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("a goal's first round could not be opened", {
                targetId,
                goalId,
                cause,
              }),
            ),
          );

        /**
         * Opens the round YOLO mode begins with (round yolo1), whatever Plan automatically
         * says: the operator turned it on. Read from the rows, so a restart between the two
         * opens it too; while another round of the goal runs, its end asks again.
         */
        const openYoloRound = (
          targetId: string,
          goalId: string,
        ): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (Option.isNone(yolo)) return;
            const due = yield* Effect.scoped(
              Effect.flatMap(stores.open(targetId), (store) =>
                store.yoloRoundDue(goalId),
              ),
            );
            if (due) yield* openNow(targetId, goalId, "in YOLO mode");
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                "the round YOLO mode begins with could not be opened",
                { targetId, goalId, cause },
              ),
            ),
          );

        /** One round, now, unless one of the goal runs; a refusal is recorded. */
        const openNow = (targetId: string, goalId: string, when: string) =>
          Effect.gen(function* () {
            const rounds = yield* planner.running;
            if (rounds.some((round) => round.goalId === goalId)) return;
            const opened = yield* Effect.result(
              opener.open({
                targetId,
                goalId,
                trigger: { startedBy: "plan_next", intentIds: [] },
              }),
            );
            if (opened._tag === "Success") {
              yield* Effect.logInfo(
                `the goal loop opened a goal's first round ${when}`,
                { targetId, goalId, roundId: opened.success.roundId },
              );
              return;
            }
            const failure = opened.failure;
            if (
              failure._tag === "PlanRefused" &&
              failure.reason === "goal_busy"
            )
              return;
            yield* recordRefusal({
              targetId,
              goalId,
              trigger: "plan_next",
              reason:
                failure._tag === "PlanRefused" ? failure.reason : failure._tag,
              detail:
                failure._tag === "PlanRefused"
                  ? failure.detail
                  : failure.message,
            });
          });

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
            let eligible = 0;
            for (const goalId of running) {
              const state = yield* goalState(row.targetId, goalId);
              if (!state.eligible) continue;
              eligible += 1;
              // Re-armed from startup (decision 1): the last round's end died with the
              // process that saw it.
              yield* arm(row.targetId, goalId);
            }
            goals += eligible;
            // Every running goal, planned by hand or not: what a pause held is resumed
            // (bug-forge B fix 1, M2).
            if (running.length > 0) yield* requestCheck(row.targetId);
            const inYolo = yield* Effect.scoped(
              Option.isNone(yolo)
                ? Effect.succeed([] as readonly string[])
                : Effect.flatMap(
                    stores.open(row.targetId),
                    (store) => store.goalsInYolo,
                  ),
            ).pipe(Effect.orElseSucceed(() => [] as readonly string[]));
            for (const goalId of inYolo) yield* forYolo(row.targetId, goalId);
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
