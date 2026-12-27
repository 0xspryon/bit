/**
 * The goal agent's question whether to turn on YOLO mode (round yolo1): only the operator's
 * Turn on turns it on, the check can still refuse it, and every other end of the question
 * leaves it off. A real file, the real {@link YoloMode}; the goal chat, its dock and the
 * harnesses are recorders.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime, PubSub, type Result } from "effect";
import { SqlClient } from "effect/sql";

import type { HarnessResolver } from "../harness/resolver";
import { sqliteLayer } from "../persistence/sql";
import { callerScopeOf, type GoalCaller } from "../persistence/store";
import type { TargetStores } from "../persistence/targetStores";
import { RunNarrations } from "../run/narration";
import { ReportReview } from "../run/reportReview";
import { LoopSignals } from "../run/steering";
import { Triage } from "../run/triage";
import {
  GOAL,
  HOST,
  TARGET,
  fallbackWorld,
  type FallbackWorld,
} from "./fallbackStageTestKit";
import { GoalConversations } from "./goalConversation";
import { YoloMode } from "./yoloMode";
import { NOT_YET, TURN_ON, YOLO_FIELD_KEY } from "./yoloQuestion";
import { YoloRequests } from "./yoloRequests";

const worlds: FallbackWorld[] = [];
const services: { readonly dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const world of worlds.splice(0)) {
    await world.runtime.dispose();
    rmSync(world.scratch, { recursive: true, force: true });
  }
});

const CHAT = "gas_one";
const caller = (goalSessionId = CHAT): GoalCaller => ({
  _tag: "goal",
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
const SUMMARY =
  "Two test accounts and the lab's end are saved. Everything else I decide.";

const worldOf = async (options?: Parameters<typeof fallbackWorld>[1]) => {
  const world = await fallbackWorld({}, options);
  worlds.push(world);
  await world.onStore((store) =>
    Effect.forEach([CHAT, "gas_two"], (goalSessionId) =>
      store.recordGoalSession({
        goalSessionId,
        goalId: GOAL,
        targetId: TARGET,
        harnessSessionId: `ses_${goalSessionId}`,
        harnessInstanceId: null,
        model: "m",
      }),
    ),
  );
  const told: { readonly session: string; readonly text: string }[] = [];
  /** What the dock was sent: asked, or how the question settled. */
  const dock: string[] = [];
  const held = new Set([CHAT, "gas_two"]);
  const service = async () => {
    const context = await world.runtime.runPromise(
      Effect.context<TargetStores | HarnessResolver | LoopSignals>(),
    );
    const runtime = ManagedRuntime.make(
      YoloRequests.layer.pipe(
        Layer.provideMerge(
          YoloMode.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Triage, {} as unknown as Triage["Service"]),
                Layer.succeed(
                  ReportReview,
                  {} as unknown as ReportReview["Service"],
                ),
              ),
            ),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              GoalConversations,
              GoalConversations.of({
                live: (id: string) =>
                  held.has(id)
                    ? { sessionId: `ses_${id}`, model: "m", goalId: GOAL }
                    : undefined,
                send: (input: {
                  readonly goalSessionId?: string;
                  readonly text: string;
                  readonly onTaken?: Effect.Effect<void>;
                }) =>
                  Effect.gen(function* () {
                    told.push({
                      session: input.goalSessionId ?? "",
                      text: input.text,
                    });
                    if (input.onTaken !== undefined) yield* input.onTaken;
                    return { conversation: "continued" };
                  }),
              } as unknown as GoalConversations["Service"]),
            ),
            Layer.succeed(
              RunNarrations,
              RunNarrations.of({
                publish: (input: {
                  readonly entry: {
                    readonly detail?: { _tag: string; settled?: string };
                  };
                }) =>
                  Effect.sync(() => {
                    dock.push(
                      input.entry.detail?.settled ??
                        input.entry.detail?._tag ??
                        "",
                    );
                  }),
              } as unknown as RunNarrations["Service"]),
            ),
          ),
        ),
        Layer.provide(Layer.succeedContext(context)),
      ),
    );
    services.push(runtime);
    await runtime.runPromise(Effect.flatMap(YoloRequests, () => Effect.void));
    return {
      requests: <A, E>(
        use: (it: YoloRequests["Service"]) => Effect.Effect<A, E>,
      ) => runtime.runPromise(Effect.result(Effect.flatMap(YoloRequests, use))),
      mode: <A, E>(use: (it: YoloMode["Service"]) => Effect.Effect<A, E>) =>
        runtime.runPromise(Effect.result(Effect.flatMap(YoloMode, use))),
    };
  };
  const sql = <A, E>(
    body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(SqlClient.SqlClient, body).pipe(
          Effect.provide(
            sqliteLayer(
              join(world.scratch, "fleet", "targets", TARGET, "hunt.sqlite"),
            ),
          ),
          Effect.orDie,
        ),
      ),
    );
  const isOn = async () =>
    (await world.onStore((store) => store.yoloOf(GOAL)))?.by;
  return { world, service, told, dock, held, sql, isOn };
};

type Service = Awaited<
  ReturnType<Awaited<ReturnType<typeof worldOf>>["service"]>
>;

const ask = async (service: Service, session = CHAT, operationId = "op-1") => {
  const asked = await service.requests((it) =>
    it.request({ caller: caller(session), operationId, summary: SUMMARY }),
  );
  return asked;
};
const askedId = async (service: Service, session = CHAT) => {
  const asked = await ask(service, session);
  if (asked._tag === "Failure") throw asked.failure;
  return asked.success.request.requestId;
};
const answering = (
  service: Service,
  requestId: string,
  choice: string,
  goalSessionId = CHAT,
) =>
  service.requests((it) =>
    it.answer({
      targetId: TARGET,
      goalId: GOAL,
      goalSessionId,
      requestId,
      answers: { [YOLO_FIELD_KEY]: [choice] },
    }),
  );
const why = (result: Result.Result<unknown, unknown>) =>
  result._tag === "Failure"
    ? (result.failure as { reason: string; detail: string })
    : undefined;
/** Waits for what a signal brings about in the service's own fiber. */
const until = async (is: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300; i += 1) {
    if (await is()) return;
    await Bun.sleep(10);
  }
  throw new Error("it never came about");
};

describe("the operator's answer", () => {
  test("asking turns nothing on; Turn on does, says who asked, and tells the agent once", async () => {
    const at = await worldOf();
    const service = await at.service();
    const id = await askedId(service);
    expect(await at.isOn()).toBeUndefined();
    expect([at.dock, at.told]).toEqual([["question"], []]);
    const answered = await answering(service, id, TURN_ON);
    expect(answered).toMatchObject({
      _tag: "Success",
      success: { questionId: id, settled: "answered" },
    });
    expect(await at.isOn()).toBe("chat");
    expect(at.dock).toEqual(["question", "answered"]);
    expect(at.told.map((each) => each.session)).toEqual([CHAT]);
    expect(at.told[0]?.text).toContain("YOLO mode is on");
    // A second answer finds nothing to settle, and turning it off again is not undone by it.
    await at.world.onStore((store) => store.turnOffYolo(HOST, GOAL));
    expect(why(await answering(service, id, TURN_ON))?.reason).toBe("settled");
    expect(await at.isOn()).toBeUndefined();
  });

  test("Not yet, the operator's own words and a closed dock leave it off, and the agent reads which", async () => {
    const at = await worldOf();
    const service = await at.service();
    const cases: [string | undefined, string][] = [
      [NOT_YET, "YOLO mode is off"],
      // Whatever they say: only the choice turns it on.
      ["Turn on tomorrow, the lab is down", "Turn on tomorrow"],
      [undefined, "YOLO mode is off"],
    ];
    for (const [index, [choice, words]] of cases.entries()) {
      const asked = await ask(service, CHAT, `op-${String(index)}`);
      if (asked._tag === "Failure") throw asked.failure;
      const id = asked.success.request.requestId;
      const settled =
        choice === undefined
          ? await service.requests((it) =>
              it.dismiss({ targetId: TARGET, goalId: GOAL, requestId: id }),
            )
          : await answering(service, id, choice);
      expect(settled._tag).toBe("Success");
      expect(await at.isOn()).toBeUndefined();
      expect(at.told.at(-1)?.text).toContain(words);
    }
    expect(at.dock).toEqual([
      "question",
      "answered",
      "question",
      "answered",
      "question",
      "dismissed",
    ]);
  });

  test("a fallback gone between the question and Turn on: off, and both the operator and the agent read why", async () => {
    const at = await worldOf();
    const service = await at.service();
    const id = await askedId(service);
    await at.world.onStore((store) =>
      Effect.flatMap(store.goalSettings(GOAL), (stored) =>
        store.saveGoalSettings(
          GOAL,
          { ...stored.settings, fallbackMain: null },
          stored.version,
        ),
      ),
    );
    const answered = await answering(service, id, TURN_ON);
    if (answered._tag === "Failure") throw answered.failure;
    expect((answered.success as { notice?: string }).notice).toContain(
      "has no fallback main agent",
    );
    expect(await at.isOn()).toBeUndefined();
    expect(at.told.at(-1)?.text).toContain("has no fallback main agent");
  });

  test("only its own chat answers it, with one answer to its one question", async () => {
    const at = await worldOf();
    const service = await at.service();
    const id = await askedId(service);
    expect(why(await answering(service, id, TURN_ON, "gas_two"))?.reason).toBe(
      "settled",
    );
    for (const answers of [
      {},
      { [YOLO_FIELD_KEY]: [TURN_ON, NOT_YET] },
      { [YOLO_FIELD_KEY]: [TURN_ON], more: ["x"] },
    ])
      expect(
        why(
          await service.requests((it) =>
            it.answer({
              targetId: TARGET,
              goalId: GOAL,
              requestId: id,
              answers: answers as never,
            }),
          ),
        )?.reason,
      ).toBe("invalid");
    expect(await at.isOn()).toBeUndefined();
    expect(at.dock).toEqual(["question"]);
  });
});

describe("what is not asked", () => {
  test("a goal that could not be turned on now: the agent reads what is missing, the operator sees nothing", async () => {
    const at = await worldOf({ fallback: null });
    const service = await at.service();
    const refused = why(await ask(service));
    expect(refused?.reason).toBe("cannot_turn_on");
    expect(refused?.detail).toContain("the operator was NOT asked");
    expect(refused?.detail).toContain("has no fallback main agent");
    expect(at.dock).toEqual([]);
  });

  test("a repeated call asks nothing twice, a second question waits, and one already on is said so", async () => {
    const at = await worldOf();
    const service = await at.service();
    const id = await askedId(service);
    const again = await ask(service);
    expect(again).toMatchObject({
      _tag: "Success",
      success: { replayed: true, request: { requestId: id } },
    });
    expect(at.dock).toEqual(["question"]);
    expect(why(await ask(service, CHAT, "op-2"))?.reason).toBe("request_open");
    await answering(service, id, TURN_ON);
    expect(why(await ask(service, CHAT, "op-3"))?.reason).toBe("already_on");
    at.held.delete(CHAT);
    expect(why(await ask(service, CHAT, "op-4"))?.reason).toBe(
      "session_not_held",
    );
  });
});

describe("a question nobody answered", () => {
  test("the chat's end withdraws its own question and no other chat's", async () => {
    const at = await worldOf();
    const service = await at.service();
    const one = await askedId(service);
    const two = await askedId(service, "gas_two");
    await service.requests((it) => it.withdrawForSession(TARGET, CHAT));
    expect(why(await answering(service, one, TURN_ON))?.reason).toBe("settled");
    expect(await at.isOn()).toBeUndefined();
    expect((await answering(service, two, TURN_ON, "gas_two"))._tag).toBe(
      "Success",
    );
    expect(await at.isOn()).toBe("chat");
  });

  test("the goal's switch and the goal's end withdraw it, and the agent hears which", async () => {
    const at = await worldOf();
    const service = await at.service();
    const one = await askedId(service);
    await service.mode((it) =>
      it.turnOn({ targetId: TARGET, goalId: GOAL }, { by: "switch" }),
    );
    await until(() => at.told.length > 0);
    expect(at.dock).toContain("withdrawn");
    expect(at.told.at(-1)?.text).toContain("goal's switch");
    expect(why(await answering(service, one, TURN_ON))?.reason).toBe("settled");
    expect(await at.isOn()).toBe("switch");

    const ending = await worldOf();
    const other = await ending.service();
    const two = await askedId(other);
    await ending.sql((sql) => sql`UPDATE goals SET status = 'completed_met'`);
    await ending.world.runtime.runPromise(
      Effect.flatMap(LoopSignals, (signals) =>
        PubSub.publish(signals.published, {
          _tag: "goalChanged",
          targetId: TARGET,
          goalId: GOAL,
        }),
      ),
    );
    await until(() => ending.dock.includes("withdrawn"));
    expect(why(await answering(other, two, TURN_ON))?.reason).toBe("settled");
    expect(await ending.isOn()).toBeUndefined();
  });

  test("a restart withdraws it; one whose Turn on the stop cut before its record counts as turned on", async () => {
    const at = await worldOf();
    const id = await askedId(await at.service());
    const next = await at.service();
    const swept = await next.requests((it) =>
      it.sweep(TARGET, Date.now() + 1000),
    );
    expect(swept).toMatchObject({ _tag: "Success", success: [id] });
    expect(await at.isOn()).toBeUndefined();
    expect(at.told.at(-1)?.text).toContain("restarted before");

    const cut = await worldOf();
    const asked = await askedId(await cut.service());
    await Bun.sleep(5);
    await cut.world.onStore((store) =>
      store.turnOnYolo(HOST, GOAL, { by: "chat", goalSessionId: CHAT }),
    );
    const after = await cut.service();
    expect(
      await after.requests((it) => it.sweep(TARGET, Date.now() + 1000)),
    ).toMatchObject({ _tag: "Success", success: [] });
    const row = await cut.world.onStore((store) => store.yoloRequest(asked));
    expect(row?.state).toBe("turned_on");
  });

  test("a chat that is not held is told when it is resumed, not lost", async () => {
    const at = await worldOf();
    const service = await at.service();
    await askedId(service);
    at.held.clear();
    await service.requests((it) => it.sweep(TARGET, Date.now() + 1000));
    expect(at.told).toEqual([]);
    const untold = await at.world.onStore((store) => store.untoldYoloRequests);
    expect(untold.map((each) => each.state)).toEqual(["withdrawn"]);
  });
});
