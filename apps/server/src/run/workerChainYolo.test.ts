/**
 * The worker chain in a goal in YOLO mode (round yolo1), driven through the real run
 * supervisor and a real target store against a scripted harness (see `workerChain.test.ts`):
 * what a worker is told, and what a chain does whose worker is parked on a report nobody
 * could check.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { YOLO_RULES } from "@bit/prompts";
import { Effect } from "effect";

import { reportThrough } from "../persistence/fixtures";
import { RunSupervisor } from "./supervisor";
import {
  HOST,
  afterTriage,
  attemptsOf,
  callerOf,
  citedPositive,
  input,
  intentOf,
  kindIntent,
  newWorld,
  onStore,
  release,
  removeTestDirectories,
  until,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

const turnOn = (world: World) =>
  onStore(world, (store) => store.turnOnYolo(HOST, "goal-1", { by: "switch" }));
const start = (world: World, intentId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
  );

describe("what a worker is told", () => {
  test("the rules of YOLO mode from the run that starts in it, and no word of it otherwise", async () => {
    const world = newWorld();
    try {
      const { intentId, lead } = await kindIntent(world, "verification");
      const off = await start(world, intentId);
      const toldOff =
        world.fake.session(off.harnessSessionId).systemPrompt ?? "";
      expect(toldOff).not.toContain("YOLO");
      expect(toldOff.length).toBeGreaterThan(100);
      await release(world, off.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      await turnOn(world);
      const on = await start(world, lead);
      expect(
        world.fake.session(on.harnessSessionId).systemPrompt ?? "",
      ).toContain(YOLO_RULES.worker.trim());
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("a worker parked on a report that could not be checked", () => {
  test("off: it stays parked for the operator; marked unchecked in YOLO mode: the next worker goes on, and nobody is asked for a summary of a session that ended", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId } = await kindIntent(world, "finding", 1);
      const started = await start(world, intentId);
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      const { reportId } = await onStore(world, (store) =>
        Effect.gen(function* () {
          const waiting = yield* reportThrough(store, caller, ["185"], []);
          yield* store.failReportStage(
            waiting.reportId,
            "triage",
            "no proxy tool",
          );
          return waiting;
        }),
      );
      await release(world, started.harnessSessionId);
      await until(
        () => attemptsOf(world, intentId),
        (rows) =>
          rows.at(-1)?.parked_at != null && rows.at(-1)?.status !== "running",
      );
      const what = { kind: "report_waiting", id: reportId } as const;
      // Off: it is the operator's, and driving the chain moves nothing.
      expect(
        await onStore(world, (store) => store.markUnchecked(what, "Twice.")),
      ).toBeUndefined();
      await afterTriage(world, intentId);
      expect(await attemptsOf(world, intentId)).toHaveLength(1);

      await turnOn(world);
      expect(
        await onStore(world, (store) => store.markUnchecked(what, "Twice.")),
      ).toEqual({ intentId, goalId: "goal-1" });
      await afterTriage(world, intentId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 2,
      );
      expect(rows[0]?.handoff_state).toBe("not_asked");
      expect(rows[1]?.status).toBe("running");
      expect(
        await onStore(world, (store) => store.reportHoldingIntent(intentId)),
      ).toBeUndefined();
    } finally {
      await world.runtime.dispose();
    }
  });
});
