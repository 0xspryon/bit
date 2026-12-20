/**
 * The `goal-loop` cron monitor (plan Task 6, Review Focus 5): one check-in per window,
 * summing up that window's ticks, and nothing for a window the server did not finish.
 *
 * The window logic runs on the `TestClock` against a reporter that records its calls; one
 * test runs the real SDK against the recorder to show what Rustrak receives.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import {
  GOAL_LOOP_MONITOR_CONFIG,
  GoalLoopMonitor,
  goalLoopMonitorLayer,
} from "./goalLoopMonitor";
import { itemsOf, startRecorder } from "./recorder";
import {
  initErrorReporting,
  type CheckIn,
  type MonitorConfig,
} from "./reporting";

const WINDOW = 1_000;

const recording = () => {
  const sent: { checkIn: CheckIn; monitor: MonitorConfig }[] = [];
  return {
    sent,
    reporter: {
      checkIn: (checkIn: CheckIn, monitor: MonitorConfig) => {
        sent.push({ checkIn, monitor });
      },
    },
  };
};

const statuses = (sent: ReturnType<typeof recording>["sent"]) =>
  sent.map((one) => one.checkIn.status);

/** Runs `body` with the monitor in its own scope, on a test clock that outlives it. */
const withMonitor = (
  reporter: ReturnType<typeof recording>["reporter"],
  body: Effect.Effect<void, never, never>,
  after: Effect.Effect<void> = Effect.void,
) =>
  Effect.runPromise(
    Effect.andThen(
      body.pipe(Effect.provide(goalLoopMonitorLayer(reporter, WINDOW))),
      after,
    ).pipe(Effect.provide(TestClock.layer())),
  );

describe("the goal-loop monitor", () => {
  test("a window with no ticks still checks in ok: the scheduler is alive", async () => {
    const { sent, reporter } = recording();
    await withMonitor(reporter, TestClock.adjust(WINDOW));
    expect(statuses(sent)).toEqual(["ok"]);
    expect(sent[0]!.checkIn.monitorSlug).toBe("goal-loop");
    expect(sent[0]!.monitor).toEqual(GOAL_LOOP_MONITOR_CONFIG);
  });

  test("fifty ticks from five goals in one window are one check-in", async () => {
    const { sent, reporter } = recording();
    await withMonitor(
      reporter,
      Effect.gen(function* () {
        const monitor = yield* GoalLoopMonitor;
        for (let tick = 0; tick < 50; tick += 1) {
          yield* monitor.recordTick("ok");
          yield* TestClock.adjust(WINDOW / 60);
        }
        yield* TestClock.adjust(WINDOW);
      }),
    );
    // 50/60 of a window, then a whole one more: one window has ended, the second has not.
    expect(statuses(sent)).toEqual(["ok"]);
  });

  test("one failed tick makes its window error, and the next window is ok again", async () => {
    const { sent, reporter } = recording();
    await withMonitor(
      reporter,
      Effect.gen(function* () {
        const monitor = yield* GoalLoopMonitor;
        yield* monitor.recordTick("ok");
        yield* monitor.recordTick("error");
        yield* monitor.recordTick("ok");
        yield* TestClock.adjust(WINDOW);
        yield* monitor.recordTick("ok");
        yield* TestClock.adjust(WINDOW);
      }),
    );
    expect(statuses(sent)).toEqual(["error", "ok"]);
  });

  test("a server stopped mid-window sends nothing for that window", async () => {
    const { sent, reporter } = recording();
    await withMonitor(
      reporter,
      Effect.gen(function* () {
        yield* TestClock.adjust(WINDOW);
        const monitor = yield* GoalLoopMonitor;
        yield* monitor.recordTick("error");
        yield* TestClock.adjust(WINDOW / 2);
      }),
      // The monitor's scope has closed; time goes on past where its window would end.
      TestClock.adjust(WINDOW * 3),
    );
    expect(statuses(sent)).toEqual(["ok"]);
  });

  test("without a monitor provided, a tick is a no-op", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const monitor = yield* GoalLoopMonitor;
        yield* monitor.recordTick("error");
      }),
    );
  });

  test("Rustrak receives a check_in with the slug, status, environment and monitor_config", async () => {
    const recorder = await startRecorder();
    const reporter = await initErrorReporting({
      dsn: recorder.dsn,
      release: "bit@0.0.0-test",
      environment: "test",
      processHandlers: false,
    });
    try {
      expect(reporter).toBeDefined();
      await Effect.runPromise(
        Effect.gen(function* () {
          const monitor = yield* GoalLoopMonitor;
          yield* monitor.recordTick("error");
          yield* Effect.sleep(80);
        }).pipe(Effect.provide(goalLoopMonitorLayer(reporter!, 50))),
      );
      await reporter!.flush(2_000);
      await recorder.waitFor(1, 5_000);
      const checkIns = itemsOf(recorder.envelopes(), "check_in");
      expect(checkIns.length).toBe(1);
      const payload = checkIns[0]!;
      expect(payload["monitor_slug"]).toBe("goal-loop");
      expect(payload["status"]).toBe("error");
      expect(payload["environment"]).toBe("test");
      expect(payload["release"]).toBe("bit@0.0.0-test");
      expect(payload["monitor_config"]).toEqual({
        schedule: { type: "interval", value: 10, unit: "minute" },
        checkin_margin: 5,
        max_runtime: 10,
      });
    } finally {
      await reporter?.close(2_000);
      await recorder.stop();
    }
  });
});
