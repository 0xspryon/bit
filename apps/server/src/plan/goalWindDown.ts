/**
 * Pause, End and finishing a goal: the wind-down (slice 6d, bug-forge B).
 *
 * ## What it does
 *
 * Pause, End goal, Mark as complete and the planner's Met / Not met start a goal's wind-down
 * in the transaction that changes the goal's status (`store.ts`, `startWindDownWithin`). This
 * service drives it, one fiber per goal:
 *
 * 1. **Ask.** Every running worker attempt of the goal gets the "Pause wind-down request"
 *    ({@link RunSupervisor.windDown}), and so does the round in flight on it — its running
 *    stage, and no later stage starts ({@link PlanSupervisor.windDown}). A start still
 *    starting is stopped; an attempt whose turn already ended runs its chain step as usual.
 *    The round whose main agent recorded the goal Met is not asked: it is finishing its own
 *    turn, and waiting on it from inside it would deadlock.
 * 2. **Wait.** Each agent asked has the window ({@link WindDownOptions.windowMs}, five minutes)
 *    from the moment it was asked — the time recorded on its row. What is still running when
 *    its window runs out is **force-stopped**: the tool call in flight is recorded as an
 *    uncertain outcome, then it is stopped on Stop's path.
 * 3. **End.** Once nothing of it runs any more, every worker session of the goal this process
 *    still holds is ended and every credential of its attempts revoked
 *    ({@link RunSupervisor.endGoalSessions}; a planner stage ends its own session as it
 *    closes), and the wind-down is recorded finished. **Goal-agent sessions are never ended**
 *    (the operator's decision 2): the goal chat stays open throughout.
 *
 * ## Races, and the rule for each
 *
 * - **Pause twice** — the store writes nothing the second time; a poke finds the same
 *   wind-down and the driver already running.
 * - **Pause, then Resume inside the window** — the wind-down is not cancelled: what was asked
 *   finishes or is force-stopped as before. While the goal runs again nothing new is asked;
 *   new work starts under "Run at most" (the wound-down attempts still count until they end),
 *   and an intent the pause held is resumed by the loop once its attempt has let it go.
 * - **End during a pause's wind-down** — escalates it: `why` becomes ended, the clock is kept
 *   (an agent already asked keeps its own), nothing is asked twice.
 * - **A worker finishing during it** — one whose turn ended before it was asked runs its chain
 *   step as usual and its result counts; the next worker of its chain is not started (the goal
 *   is not running), and the intent is held for Resume. One that was asked settles as a
 *   paused-stop, unless it recorded a positive result, which completes its intent as always.
 * - **A planner round settling during it** — counts as it would have; no later stage starts.
 * - **Stop worker… during it** — is the operator's stop: "Stopped by you", the chain paused for
 *   the operator; the force-stop finds nothing left to stop.
 *
 * ## Restart
 *
 * The clock is on the rows, so a server that stops mid-wind-down settles it at its next
 * start: the startup sweep has already settled every attempt and round the dead process
 * left (`recovery/reconcile.ts`), and the worker chains have been driven on, so
 * {@link GoalWindDowns.begin} finds nothing of the goal running and finishes each wind-down
 * at once (`settledBy: "restart"`). Nothing is left marked running on a paused or ended goal.
 */
import { Context, Effect, FiberMap, Layer, Option, PubSub } from "effect";

import { FleetStore } from "../persistence/fleet";
import { TargetStores } from "../persistence/targetStores";
import type { WindDownInProgress } from "../persistence/windDownStore";
import { RunSupervisor } from "../run/supervisor";
import { LoopSignals, announce } from "../run/steering";
import { WIND_DOWN_MS } from "../run/windDownWindow";
import { PlanSupervisor } from "./planSupervisor";

export { WIND_DOWN_MS } from "../run/windDownWindow";

/** How often a wind-down looks again while something of it still runs. */
export const WIND_DOWN_TICK_MS = 1_000;

export interface WindDownOptions {
  readonly windowMs?: number | undefined;
  readonly tickMs?: number | undefined;
}

/** What a goal's wind-down shows while it runs (slice 6d): how many agents, until when. */
export interface WindDownStatus {
  /** Workers and planner stages of the goal still running under it. */
  readonly agents: number;
  /** When the last of them is force-stopped, at the latest. */
  readonly deadlineAt: number;
}

export class GoalWindDowns extends Context.Service<
  GoalWindDowns,
  {
    /**
     * Makes sure the goal's wind-down is being driven, if it has one in progress: called
     * after Pause, End and completion. Never fails, never waits for the wind-down.
     */
    readonly request: (targetId: string, goalId: string) => Effect.Effect<void>;
    /**
     * At startup, after the sweep and the chains: drives every wind-down a stopped server
     * left, which finds nothing running and finishes it.
     */
    readonly begin: Effect.Effect<void>;
    /**
     * A goal's wind-down as it runs here, or `undefined` when none is being driven. A plain
     * read of what the driver last saw, so a goal's view can carry it without waiting.
     */
    readonly status: (goalId: string) => WindDownStatus | undefined;
    /** The window, in milliseconds. */
    readonly windowMs: number;
  }
>()("bit/plan/GoalWindDowns") {
  /** A process with no wind-down: nothing is asked, and a status is never shown. */
  static readonly none = Layer.succeed(
    GoalWindDowns,
    GoalWindDowns.of({
      request: () => Effect.void,
      begin: Effect.void,
      status: () => undefined,
      windowMs: WIND_DOWN_MS,
    }),
  );

  static readonly layer = (
    options?: WindDownOptions,
  ): Layer.Layer<
    GoalWindDowns,
    never,
    RunSupervisor | PlanSupervisor | TargetStores | FleetStore
  > =>
    Layer.effect(
      GoalWindDowns,
      Effect.gen(function* () {
        const windowMs = options?.windowMs ?? WIND_DOWN_MS;
        const tickMs = options?.tickMs ?? WIND_DOWN_TICK_MS;
        const runs = yield* RunSupervisor;
        const planner = yield* PlanSupervisor;
        const stores = yield* TargetStores;
        const fleet = yield* FleetStore;
        const signals = yield* Effect.serviceOption(LoopSignals);
        const layerScope = yield* Effect.scope;
        const drivers = yield* FiberMap.make<string, void, never>();
        /** What each driver shows, by goal, while it runs. */
        const statuses = new Map<string, WindDownStatus>();

        const minutesOf = (ms: number): number =>
          Math.max(1, Math.round(ms / 60_000));

        /**
         * Drives one goal's wind-down until it is finished. `startup`: a stopped server left
         * it, and what it finds settled was settled by the sweep.
         */
        const drive = (
          targetId: string,
          goalId: string,
          startup: boolean,
        ): Effect.Effect<void> =>
          Effect.gen(function* () {
            let settledAtStartup = startup;
            /** Every attempt this wind-down is waiting on, with its deadline. */
            const attempts = new Map<string, number>();
            /** Every round it is waiting on, with its deadline. */
            const rounds = new Map<string, number>();
            const stopped = new Set<string>();
            let clock: number | undefined;
            for (;;) {
              const read = yield* Effect.scoped(
                Effect.flatMap(stores.open(targetId), (store) =>
                  Effect.all({
                    windDown: store.windDownOf(goalId),
                    goal: store.loadGoal(goalId),
                  }),
                ),
              );
              const windDown: WindDownInProgress | undefined = read.windDown;
              if (windDown === undefined) return;
              // A new wind-down replaced the one this drove (finished, then a new Pause).
              if (clock !== undefined && clock !== windDown.startedAt) {
                attempts.clear();
                rounds.clear();
              }
              clock = windDown.startedAt;
              const goalDeadline = windDown.startedAt + windowMs;
              const notRunning = read.goal?.status !== "running";
              const now = Date.now();

              // 1. Ask: only while the goal is not running — after a Resume nothing new is.
              const active = (yield* runs.active).filter(
                (run) => run.targetId === targetId && run.goalId === goalId,
              );
              const inFlight = (yield* planner.running).filter(
                (round) =>
                  round.targetId === targetId && round.goalId === goalId,
              );
              if (notRunning) {
                for (const run of active) {
                  if (attempts.has(run.attemptId)) continue;
                  const asked = yield* runs.windDown({
                    targetId,
                    goalId,
                    attemptId: run.attemptId,
                    why: windDown.why,
                    minutes: minutesOf(windowMs),
                  });
                  attempts.set(
                    run.attemptId,
                    (asked._tag === "delivered" || asked._tag === "undelivered"
                      ? asked.at
                      : now) + windowMs,
                  );
                }
                for (const round of inFlight) {
                  if (rounds.has(round.roundId)) continue;
                  // The main agent that recorded Met is finishing its own turn: not asked,
                  // only stopped if it outlasts the goal's own window.
                  if (round.roundId === windDown.roundId) {
                    rounds.set(round.roundId, goalDeadline);
                    continue;
                  }
                  const at = yield* planner.windDown({
                    roundId: round.roundId,
                    why: windDown.why,
                    minutes: minutesOf(windowMs),
                  });
                  rounds.set(round.roundId, (at ?? now) + windowMs);
                }
              }

              // 2. Force-stop what outlasted its window.
              const activeIds = new Set(active.map((run) => run.attemptId));
              const roundIds = new Set(inFlight.map((round) => round.roundId));
              for (const [attemptId, deadline] of attempts) {
                if (!activeIds.has(attemptId)) continue;
                if (Date.now() >= deadline && !stopped.has(attemptId)) {
                  stopped.add(attemptId);
                  yield* runs.forceStop(attemptId, windDown.why);
                }
              }
              for (const [roundId, deadline] of rounds) {
                if (!roundIds.has(roundId)) continue;
                if (Date.now() >= deadline && !stopped.has(roundId)) {
                  stopped.add(roundId);
                  yield* planner.forceStop(roundId);
                }
              }

              // 3. Drained: nothing of the goal runs (paused or ended), or — once it runs again
              //    — nothing of what was asked.
              const stillActive = (yield* runs.active).filter(
                (run) => run.targetId === targetId && run.goalId === goalId,
              );
              const stillRunning = (yield* planner.running).filter(
                (round) =>
                  round.targetId === targetId && round.goalId === goalId,
              );
              const waiting =
                stillActive.filter(
                  (run) => notRunning || attempts.has(run.attemptId),
                ).length +
                stillRunning.filter(
                  (round) => notRunning || rounds.has(round.roundId),
                ).length;
              if (waiting === 0) {
                const ended = yield* runs.endGoalSessions({ targetId, goalId });
                const finished = yield* Effect.scoped(
                  Effect.flatMap(stores.open(targetId), (store) =>
                    store.finishWindDown({
                      goalId,
                      startedAt: windDown.startedAt,
                      settledBy: settledAtStartup ? "restart" : "drained",
                      forceStopped: stopped.size,
                    }),
                  ),
                );
                statuses.delete(goalId);
                yield* Effect.logInfo("a goal's wind-down finished", {
                  targetId,
                  goalId,
                  why: windDown.why,
                  settledBy: settledAtStartup ? "restart" : "drained",
                  forceStopped: stopped.size,
                  sessionsEnded: ended,
                  recorded: finished,
                });
                yield* announce(signals, {
                  _tag: "goalChanged",
                  targetId,
                  goalId,
                });
                // Read once more: a Pause that landed while this one finished started a new
                // wind-down, which this driver takes on rather than a poke that found it busy.
                settledAtStartup = false;
                continue;
              }
              const deadlines = [
                ...[...attempts].filter(([id]) =>
                  stillActive.some((run) => run.attemptId === id),
                ),
                ...[...rounds].filter(([id]) =>
                  stillRunning.some((round) => round.roundId === id),
                ),
              ].map(([, deadline]) => deadline);
              statuses.set(goalId, {
                agents: waiting,
                deadlineAt:
                  deadlines.length === 0
                    ? goalDeadline
                    : Math.max(...deadlines),
              });
              yield* Effect.sleep(tickMs);
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.andThen(
                Effect.sync(() => statuses.delete(goalId)),
                Effect.logError(
                  "a goal's wind-down could not be driven; it is driven again on the next pause, end or start",
                  { targetId, goalId, cause },
                ),
              ),
            ),
          );

        const request = (
          targetId: string,
          goalId: string,
          startup = false,
        ): Effect.Effect<void> =>
          Effect.asVoid(
            FiberMap.run(
              drivers,
              `${targetId}/${goalId}`,
              drive(targetId, goalId, startup),
              {
                onlyIfMissing: true,
              },
            ),
          );

        // Every goalChanged is a poke: Pause and End from the browser, Met from the planner's
        // tool, Not met from a round's settlement. A goal with no wind-down in progress is
        // read once and left.
        if (Option.isSome(signals)) {
          const subscription = yield* PubSub.subscribe(signals.value.published);
          yield* Effect.forkIn(
            Effect.forever(
              Effect.flatMap(PubSub.take(subscription), (signal) =>
                signal._tag === "goalChanged"
                  ? request(signal.targetId, signal.goalId)
                  : Effect.void,
              ),
            ),
            layerScope,
          );
        }

        const begin = Effect.gen(function* () {
          const targets = yield* fleet
            .targets()
            .pipe(Effect.orElseSucceed(() => []));
          for (const row of targets) {
            if (row.archivedAt !== undefined) continue;
            const left = yield* Effect.scoped(
              Effect.flatMap(stores.open(row.targetId), (store) =>
                store.unfinishedWindDowns(),
              ),
            ).pipe(
              Effect.orElseSucceed(() => [] as readonly WindDownInProgress[]),
            );
            for (const entry of left)
              yield* request(row.targetId, entry.goalId, true);
          }
        });

        return GoalWindDowns.of({
          request: (targetId, goalId) => request(targetId, goalId),
          begin,
          status: (goalId) => statuses.get(goalId),
          windowMs,
        });
      }),
    );
}
