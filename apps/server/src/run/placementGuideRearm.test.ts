/**
 * A compaction re-arms the placement guide (placement guide round, operator 2026-12-23): a
 * compaction can summarise the guide away while bit still counts the session as guided, so
 * the run supervisor, which reads every worker session's one compaction signal, clears the
 * attempt from the guided set (`mcp/placementGuide.ts`) and its next `record_observation`
 * is answered with the guide again.
 *
 * Both harnesses' signals reach the supervisor as the same live `compacted` marker
 * (`run/compactions.ts`). Here it is narrated as each driver narrates it: Claude Code's
 * `compact_boundary` (its uuid as the id, `auto` or `manual`; `claudeCodeClient.test.ts`
 * proves the driver's half) and Pi's `compaction_end` (the id `piCompactionId` derives, its
 * reason as the trigger, idle when the run is over; `piTranscript.test.ts` and
 * `piClient.test.ts` prove the driver's half).
 */
import { afterEach, describe, expect, test } from "bun:test";

import { Effect } from "effect";

import { PlacementGuide } from "../mcp/placementGuide";
import type { AttemptCaller } from "../persistence/store";
import { RunSupervisor } from "./supervisor";
import {
  input,
  narrate,
  newWorld,
  onStore,
  removeTestDirectories,
  seed,
  TARGET,
  until,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

/** The worker credential's caller for a started attempt, as its endpoint mints it. */
const callerOf = async (
  world: World,
  attemptId: string,
): Promise<AttemptCaller> => {
  const row = await onStore(world, (store) =>
    store.loadAttempt(attemptId, TARGET),
  );
  if (row === undefined) throw new Error(`no attempt ${attemptId}`);
  return {
    _tag: "attempt",
    callerScope: `${TARGET}/attempt/${attemptId}`,
    targetId: TARGET,
    intentId: row.intent_id,
    attemptId,
    harnessSessionId: row.harness_session_id ?? "",
    workerId: row.worker_id,
    attemptFence: row.write_fence,
  };
};

const guideOf = (world: World) =>
  world.runtime.runPromise(
    Effect.gen(function* () {
      return yield* PlacementGuide;
    }),
  );

const compactionsOf = async (world: World, attemptId: string) =>
  (
    await onStore(world, (store) => store.compactionsOfAttempts([attemptId]))
  ).get(attemptId);

/** The live `compacted` marker, as the named harness's driver narrates it. */
const compactedAs = (
  world: World,
  sessionId: string,
  compaction: { readonly id: string; readonly trigger: string },
  more: { readonly idle?: boolean },
) =>
  narrate(world, sessionId, {
    _tag: "marker",
    marker: "compacted",
    text: `The harness's summary after ${compaction.id}.`,
    compaction: { ...compaction, ...more },
  });

describe.each([
  [
    "Claude Code's compact_boundary",
    { id: "4f1c2a9e-0b7d-4e55-9a51-1f2e3d4c5b6a", trigger: "auto" },
    {},
  ],
  [
    "Pi's compaction_end",
    { id: "pi-9456d8fe-17534", trigger: "threshold" },
    { idle: true },
  ],
] as const)("%s re-arms the guide", (_name, compaction, more) => {
  test("a guided session's next record_observation gets the guide again; a replay of the same compaction re-arms nothing; another attempt is untouched", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const guide = await guideOf(world);
      const caller = await callerOf(world, started.attemptId);
      const other: AttemptCaller = {
        ...caller,
        attemptId: "attempt-other",
        harnessSessionId: "ses-other",
        callerScope: `${TARGET}/attempt/attempt-other`,
      };
      // Both guided: their next calls go through.
      expect(guide.firstRecord(caller)).toBe(true);
      expect(guide.firstRecord(other)).toBe(true);
      expect(guide.firstRecord(caller)).toBe(false);

      await Bun.sleep(30);
      await compactedAs(world, started.harnessSessionId, compaction, more);
      await until(
        async () => compactionsOf(world, started.attemptId),
        (read) => read?.count === 1,
      );
      // Re-armed: the compacted session is guided again, once; the other is not.
      expect(guide.firstRecord(caller)).toBe(true);
      expect(guide.firstRecord(caller)).toBe(false);
      expect(guide.firstRecord(other)).toBe(false);

      // The same compaction seen again (a replay, a resumed stream): no new record, no re-arm.
      await compactedAs(world, started.harnessSessionId, compaction, more);
      await Bun.sleep(200);
      expect((await compactionsOf(world, started.attemptId))?.count).toBe(1);
      expect(guide.firstRecord(caller)).toBe(false);
    } finally {
      await world.runtime.dispose();
    }
  });
});
