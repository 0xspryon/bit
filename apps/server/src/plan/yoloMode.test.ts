/**
 * The one way to turn YOLO mode on, and what bit itself gives up checking (round yolo1), on a
 * real file and real stores. The harnesses are stubs of two model families
 * ({@link fallbackWorld}); what checks a positive or a report is a recorder.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime, type Result } from "effect";
import { SqlClient } from "effect/sql";

import type { HarnessResolver } from "../harness/resolver";
import { sqliteLayer } from "../persistence/sql";
import type { TargetStores } from "../persistence/targetStores";
import { attempt, intent, report, triage } from "../persistence/waitingTestKit";
import { ReportReview } from "../run/reportReview";
import type { LoopSignals } from "../run/steering";
import { Triage, TriageUnavailable } from "../run/triage";
import {
  GOAL,
  HOST,
  ON_CLAUDE,
  TARGET,
  fallbackWorld,
  type FallbackWorld,
} from "./fallbackStageTestKit";
import { YoloMode } from "./yoloMode";

const worlds: FallbackWorld[] = [];
const services: { readonly dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const world of worlds.splice(0)) {
    await world.runtime.dispose();
    rmSync(world.scratch, { recursive: true, force: true });
  }
});

const PLACE = { targetId: TARGET, goalId: GOAL };

/** What the triager's and the reviewer's supervisors were asked, and what they answer. */
interface Checks {
  readonly retried: string[];
  readonly reports: string[];
  /** What runs now, by claim or report. */
  readonly running: Set<string>;
  refuse: TriageUnavailable | undefined;
  /** Whether a try leaves its run in the file, as a started one does. */
  opens: boolean;
  startsReports: boolean;
}

const worldOf = async (options?: Parameters<typeof fallbackWorld>[1]) => {
  const world = await fallbackWorld({}, options);
  worlds.push(world);
  const path = join(world.scratch, "fleet", "targets", TARGET, "hunt.sqlite");
  const sql = <A, E>(
    body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* SqlClient.SqlClient;
          yield* client`PRAGMA foreign_keys = OFF`;
          return yield* body(client);
        }).pipe(Effect.provide(sqliteLayer(path)), Effect.orDie),
      ),
    );
  const checks: Checks = {
    retried: [],
    reports: [],
    running: new Set(),
    refuse: undefined,
    opens: true,
    startsReports: true,
  };
  /** A YOLO service of its own: building another is the server starting again. */
  const service = async () => {
    const layer = YoloMode.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            Triage,
            Triage.of({
              checking: (id: string) => checks.running.has(id),
              retriage: (_target: string, id: string, trigger: string) =>
                Effect.suspend(() => {
                  if (checks.refuse !== undefined)
                    return Effect.fail(checks.refuse);
                  checks.retried.push(`${id} ${trigger}`);
                  return checks.opens
                    ? Effect.promise(() =>
                        sql(
                          (it) =>
                            it`INSERT INTO triage_runs (id, target_id, triage_id, number, trigger, started_at, ended_at)
                              VALUES (${`run-${id}`}, ${TARGET}, ${id}, 9, ${trigger}, 1, 2)`,
                        ),
                      )
                    : Effect.void;
                }),
            } as unknown as Triage["Service"]),
          ),
          Layer.succeed(
            ReportReview,
            ReportReview.of({
              checking: (id: string) => checks.running.has(id),
              tryOnceMore: (_target: string, id: string) =>
                Effect.sync(() => {
                  checks.reports.push(id);
                  return checks.startsReports;
                }),
            } as unknown as ReportReview["Service"]),
          ),
        ),
      ),
    );
    const context = await world.runtime.runPromise(
      Effect.context<TargetStores | HarnessResolver | LoopSignals>(),
    );
    const runtime = ManagedRuntime.make(
      layer.pipe(Layer.provide(Layer.succeedContext(context))),
    );
    services.push(runtime);
    return runtime.runPromise(Effect.flatMap(YoloMode, Effect.succeed));
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    world.runtime.runPromise(Effect.result(effect));
  return { world, sql, checks, service, run };
};

const refusal = (
  result: Result.Result<unknown, { readonly detail: string }>,
) =>
  result._tag === "Failure"
    ? {
        reason: (result.failure as { reason?: string }).reason,
        detail: result.failure.detail,
      }
    : undefined;

describe("turning it on", () => {
  test("a ready fallback of another family: on, with who and when, and the goal loop hears it; a second time nothing changes", async () => {
    const { world, service, run } = await worldOf();
    const mode = await service();
    const before = Date.now();
    const first = await run(mode.turnOn(PLACE, { by: "switch" }));
    const again = await run(
      mode.turnOn(PLACE, { by: "chat", goalSessionId: "gas_1" }),
    );
    const read = await world.onStore((store) => store.yoloOf(GOAL));
    expect(read?.by).toBe("switch");
    expect(read?.since).toBeGreaterThanOrEqual(before);
    expect([first._tag, again._tag]).toEqual(["Success", "Success"]);
    expect(
      world.signals.filter((each) => each._tag === "yoloTurnedOn").length,
    ).toBeGreaterThanOrEqual(1);
  });

  test("no fallback, one whose harness is down, and one of the main agent's family are refused by what is missing", async () => {
    const cases: [
      Parameters<typeof fallbackWorld>[1],
      string,
      readonly string[],
    ][] = [
      [
        { fallback: null },
        "no_fallback",
        ["has no fallback main agent", "goal's Settings"],
      ],
      [
        { down: { pi: "Pi is not installed" } },
        "fallback_unusable",
        ["Pi is not installed", "was not turned on"],
      ],
      [
        { fallback: ON_CLAUDE },
        "fallback_unusable",
        ["both of the claude family", "was not turned on"],
      ],
    ];
    for (const [options, reason, words] of cases) {
      const { world, service, run } = await worldOf(options);
      const mode = await service();
      for (const asked of [
        mode.turnOn(PLACE, { by: "switch" }),
        mode.turnOn(PLACE, { by: "chat", goalSessionId: "gas_1" }),
        mode.check(PLACE),
      ]) {
        const refused = refusal(
          (await run(
            asked as Effect.Effect<unknown, { detail: string }>,
          )) as never,
        );
        expect(refused?.reason).toBe(reason);
        for (const word of words) expect(refused?.detail).toContain(word);
      }
      expect(
        await world.onStore((store) => store.yoloOf(GOAL)),
      ).toBeUndefined();
      expect(world.signals.map((each) => each._tag)).not.toContain(
        "yoloTurnedOn",
      );
    }
  }, 20_000);

  test("an ended goal is refused, and turning it off twice is no failure", async () => {
    const { world, sql, service, run } = await worldOf();
    const mode = await service();
    await run(mode.turnOn(PLACE, { by: "switch" }));
    expect((await run(mode.turnOff(PLACE)))._tag).toBe("Success");
    expect((await run(mode.turnOff(PLACE)))._tag).toBe("Success");
    expect(await world.onStore((store) => store.yoloOf(GOAL))).toBeUndefined();
    await sql((it) => it`UPDATE goals SET status = 'completed_met'`);
    expect(
      refusal((await run(mode.turnOn(PLACE, { by: "switch" }))) as never)
        ?.reason,
    ).toBe("goal_ended");
  });

  test("a fallback that failed later turns nothing off: the goal says why it cannot stand in", async () => {
    const { world, service, run } = await worldOf({
      down: { pi: "Pi is not installed" },
    });
    await world.onStore((store) =>
      store.turnOnYolo(HOST, GOAL, { by: "switch" }),
    );
    const mode = await service();
    const settings = (await world.onStore((store) => store.goalSettings(GOAL)))
      .settings;
    const why = await run(mode.fallbackProblem(settings));
    expect(JSON.stringify(why)).toContain("Pi is not installed");
    expect(await world.onStore((store) => store.yoloOf(GOAL))).toBeDefined();
  });
});

describe("what could not be checked", () => {
  const seeded = async (options?: { off?: true }) => {
    const at = await worldOf();
    await at.sql((sql) =>
      Effect.gen(function* () {
        yield* intent(sql, "i-1", "open", 1);
        yield* attempt(sql, "att", "i-1", "succeeded", 1, 2);
        yield* triage(sql, "tri-1", "i-1", "pending", 5);
        yield* report(sql, "rpt-1", "i-1", "review_failed", 6);
      }),
    );
    if (options?.off !== true)
      await at.world.onStore((store) =>
        store.turnOnYolo(HOST, GOAL, { by: "switch" }),
      );
    const marks = () =>
      at.sql(
        (sql) =>
          sql`SELECT unchecked_at IS NOT NULL AS marked FROM observation_triage
              UNION ALL SELECT unchecked_at IS NOT NULL FROM report_submissions`,
      );
    return { ...at, marks };
  };
  const marked = (rows: unknown) =>
    (rows as { marked: number }[]).map((row) => row.marked === 1);

  test("one more try each; still unchecked after it: marked, and the chain it held is driven on", async () => {
    const at = await seeded();
    const mode = await at.service();
    await at.run(mode.checkWaiting(PLACE));
    expect(at.checks.retried).toEqual(["tri-1 yolo"]);
    expect(at.checks.reports).toEqual(["rpt-1"]);
    expect(marked(await at.marks())).toEqual([false, false]);
    // While a check runs nothing is given up.
    at.checks.running.add("tri-1").add("rpt-1");
    await at.run(mode.checkWaiting(PLACE));
    expect(marked(await at.marks())).toEqual([false, false]);
    at.checks.running.clear();
    await at.run(mode.checkWaiting(PLACE));
    expect(marked(await at.marks())).toEqual([true, true]);
    expect(at.checks.retried).toHaveLength(1);
    expect(at.checks.reports).toHaveLength(1);
    expect(
      at.world.signals.filter((each) => each._tag === "triageSettled"),
    ).toEqual([
      { _tag: "triageSettled", ...PLACE, intentId: "i-1" },
      { _tag: "triageSettled", ...PLACE, intentId: "i-1" },
    ]);
    const decisions = await at.world.onStore((store) =>
      store.decisionsOf(GOAL),
    );
    expect(decisions.map((each) => each.reason)).toEqual([
      "bit tried twice and could not check it; the last try: no verdict",
      "bit tried twice and could not check it",
    ]);
  });

  test("off, nothing is tried or marked", async () => {
    const at = await seeded({ off: true });
    const mode = await at.service();
    await at.run(mode.checkWaiting(PLACE));
    await at.run(mode.checkWaiting(PLACE));
    expect([at.checks.retried, at.checks.reports]).toEqual([[], []]);
    expect(marked(await at.marks())).toEqual([false, false]);
  });

  test("the server stopped after the second try: the next start marks the positive, it does not try a third time", async () => {
    const at = await seeded();
    await at.run((await at.service()).checkWaiting(PLACE));
    await at.run((await at.service()).checkWaiting(PLACE));
    expect(at.checks.retried).toEqual(["tri-1 yolo"]);
    expect(marked(await at.marks())[0]).toBe(true);
  });

  test("a try that cannot start marks it at once; one that waits for another check does not", async () => {
    const at = await seeded();
    const mode = await at.service();
    at.checks.refuse = new TriageUnavailable({
      detail: "A check of this positive is already running.",
      busy: true,
    });
    at.checks.startsReports = false;
    await at.run(mode.checkWaiting(PLACE));
    expect(marked(await at.marks())).toEqual([false, true]);
    at.checks.refuse = new TriageUnavailable({
      detail: "Pi is not installed.",
    });
    await at.run(mode.checkWaiting(PLACE));
    expect(marked(await at.marks())).toEqual([true, true]);
    const [last] = (
      await at.world.onStore((store) => store.decisionsOf(GOAL))
    ).filter((each) => each.kind === "triage_pending");
    expect(last?.reason).toContain("Pi is not installed.");
  });

  test("a try that left no run behind is not made again for ever", async () => {
    const at = await seeded();
    at.checks.opens = false;
    const mode = await at.service();
    await at.run(mode.checkWaiting(PLACE));
    await at.run(mode.checkWaiting(PLACE));
    expect(at.checks.retried).toHaveLength(1);
    expect(marked(await at.marks())[0]).toBe(true);
  });
});
