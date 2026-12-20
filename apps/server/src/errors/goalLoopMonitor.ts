/**
 * The goal loop's cron monitor in Rustrak, `goal-loop` (release design §6, plan Task 6).
 *
 * One check-in per ten-minute window, whatever the loop did in it: `ok`, or `error` if any
 * of its ticks failed (the failure itself is reported as an event by the logger). **An idle
 * window still checks in `ok`**: the monitor says "the server's scheduler is alive", so a
 * missed check-in means bit is down or stuck, not merely that no goal is running. One per
 * window, not one per tick, keeps it far under Rustrak's six-a-minute limit however many
 * goals tick.
 *
 * The window runs on a fiber of the layer's own scope. When the server stops, the scope
 * closes and the fiber is interrupted in its sleep: **the partial window is not sent**. A
 * deliberate `bit stop` therefore shows as missed after the margin, as the design says, and
 * the operator mutes the monitor while bit is meant to be off (`docs/release.md`).
 *
 * A `Context.Reference` whose default does nothing, not a required service: the goal loop
 * reads it, and every test and caller that builds the loop without a monitor gets the
 * no-op without having to provide one. `main.ts` provides {@link goalLoopMonitorLayer}
 * when `BIT_ERROR_DSN` is set.
 */
import { Context, Effect, Layer, Ref } from "effect";

import type { ErrorReporter, MonitorConfig } from "./reporting";

/** The monitor's slug in Rustrak. */
export const GOAL_LOOP_MONITOR_SLUG = "goal-loop";

/** One window: ten minutes, the heartbeat's own interval. */
export const GOAL_LOOP_WINDOW_MS = 10 * 60 * 1000;

/** What the first check-in creates the monitor with (design §6). */
export const GOAL_LOOP_MONITOR_CONFIG: MonitorConfig = {
  schedule: { type: "interval", value: 10, unit: "minute" },
  checkinMargin: 5,
  maxRuntime: 10,
};

export interface GoalLoopMonitorShape {
  /** One tick of the loop: a heartbeat that ran (`ok`), or a round check that failed. */
  readonly recordTick: (result: "ok" | "error") => Effect.Effect<void>;
}

const noop: GoalLoopMonitorShape = { recordTick: () => Effect.void };

export const GoalLoopMonitor = Context.Reference<GoalLoopMonitorShape>(
  "bit/errors/GoalLoopMonitor",
  { defaultValue: () => noop },
);

/** Explicitly nothing: what a server without `BIT_ERROR_DSN` provides. */
export const goalLoopMonitorNoop: Layer.Layer<never> = Layer.succeed(
  GoalLoopMonitor,
  noop,
);

/**
 * The monitor over `reporter`: a fiber in this layer's scope that, every `windowMs`,
 * sends one check-in for the window that just ended and starts the next one `ok`.
 */
export const goalLoopMonitorLayer = (
  reporter: Pick<ErrorReporter, "checkIn">,
  windowMs: number = GOAL_LOOP_WINDOW_MS,
): Layer.Layer<never> =>
  Layer.effect(
    GoalLoopMonitor,
    Effect.gen(function* () {
      const failed = yield* Ref.make(false);
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.sleep(windowMs).pipe(
            Effect.andThen(Ref.getAndSet(failed, false)),
            Effect.flatMap((anyFailed) =>
              Effect.sync(() => {
                reporter.checkIn(
                  {
                    monitorSlug: GOAL_LOOP_MONITOR_SLUG,
                    status: anyFailed ? "error" : "ok",
                  },
                  GOAL_LOOP_MONITOR_CONFIG,
                );
              }),
            ),
          ),
        ),
      );
      return {
        recordTick: (result) =>
          result === "error" ? Ref.set(failed, true) : Effect.void,
      } satisfies GoalLoopMonitorShape;
    }),
  );
