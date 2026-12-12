/**
 * The proxy-lookup guard (Follow-ups F, A): which sessions are refused a `proxy_unreachable`,
 * and that each is refused once at most.
 */
import { describe, expect, test } from "bun:test";

import { Deferred, Effect, Fiber, Scheduler } from "effect";
import { TestClock } from "effect/testing";

import type {
  HarnessFailure,
  MessageEntry,
  MessagePart,
} from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import { madeOtherToolCall, makeProxyLookups } from "./proxyLookup";

const call = (tool: string | undefined): MessagePart => ({
  _tag: "toolCall",
  callId: `c-${tool ?? "unnamed"}`,
  tool,
  input: "{}",
});

const entry = (...parts: MessagePart[]): MessageEntry => ({
  type: "assistant",
  text: "",
  error: undefined,
  parts,
  model: undefined,
  at: undefined,
});

const reply: MessagePart = { _tag: "reply", text: "Checking." };

describe("what counts as having looked", () => {
  test("no tool call at all, or only bit's own submit_verdict under any harness's spelling, is not a look", () => {
    expect(madeOtherToolCall([])).toBe(false);
    expect(madeOtherToolCall([entry(reply)])).toBe(false);
    expect(
      madeOtherToolCall([
        entry(call("mcp__bit-trun_1__submit_verdict")),
        entry(call("submit_verdict")),
      ]),
    ).toBe(false);
  });

  test("a tool search, a proxy read, or a call the harness did not name is", () => {
    expect(madeOtherToolCall([entry(call("ToolSearch"))])).toBe(true);
    expect(
      madeOtherToolCall([entry(reply, call("mcp__caido__caido_get_request"))]),
    ).toBe(true);
    expect(madeOtherToolCall([entry(call("caido_list_requests"))])).toBe(true);
    expect(madeOtherToolCall([entry(call(undefined))])).toBe(true);
  });

  test("a look in an earlier entry counts, though the newest entry holds only submit_verdict (n1, G1)", () => {
    // Claude Code's ToolSearch is a message of its own, before the verdict call.
    expect(
      madeOtherToolCall([
        entry(call("ToolSearch")),
        entry(reply),
        entry(call("mcp__bit-trun_1__submit_verdict")),
      ]),
    ).toBe(true);
  });
});

describe("the guard of one service", () => {
  const run = (
    read: Effect.Effect<readonly MessageEntry[], HarnessFailure>,
    body: (
      lookups: ReturnType<typeof makeProxyLookups>,
      given: Deferred.Deferred<void>,
    ) => Effect.Effect<readonly boolean[]>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const lookups = makeProxyLookups();
        const given = yield* Deferred.make<void>();
        yield* lookups.watch("run-1", read, given);
        return yield* body(lookups, given);
      }),
    );

  test("a session that never looked is refused once; the second proxy_unreachable of the run is taken", async () => {
    expect(
      await run(Effect.succeed([entry(reply)]), (lookups) =>
        Effect.all([lookups.refuse("run-1"), lookups.refuse("run-1")]),
      ),
    ).toEqual([true, false]);
  });

  test("a session that looked is never refused", async () => {
    expect(
      await run(Effect.succeed([entry(call("ToolSearch"))]), (lookups) =>
        Effect.all([lookups.refuse("run-1"), lookups.refuse("run-1")]),
      ),
    ).toEqual([false, false]);
  });

  test("a run whose verdict is already taken is not refused: its next call is answered with that verdict", async () => {
    expect(
      await run(Effect.succeed([]), (lookups, given) =>
        Effect.andThen(
          Deferred.succeed(given, undefined),
          Effect.all([lookups.refuse("run-1")]),
        ),
      ),
    ).toEqual([false]);
  });

  test("messages that cannot be read never block a verdict", async () => {
    expect(
      await run(
        Effect.fail(
          new HarnessTransportError({
            operation: "session.messages",
            status: undefined,
            tag: undefined,
            detail: "transcript gone",
            cause: undefined,
          }),
        ),
        (lookups) => Effect.all([lookups.refuse("run-1")]),
      ),
    ).toEqual([false]);
  });

  test("two proxy_unreachable calls of one never-looked run that arrive together: one is refused, the other taken (L1)", async () => {
    // The read yields, so both calls are inside it at once.
    const slow = Effect.as(Effect.sleep("50 millis"), [entry(reply)]);
    const answers = await run(slow, (lookups) =>
      Effect.all([lookups.refuse("run-1"), lookups.refuse("run-1")], {
        concurrency: "unbounded",
      }),
    );
    expect(answers.filter((refused) => refused)).toHaveLength(1);
  });

  test("…and still one of two when the scheduler may switch fibres every few operations (Follow-ups G review 1, R1-L1)", async () => {
    // A budget of 3 operations put the switch between the check of `asked` and its mark:
    // both calls were refused in 40 of 40 trials before the mark moved above every yield.
    // 1 and 2 hang the probe (a sleep among constant yields), so the smallest is 3.
    for (const budget of [3, 4, 5, 8]) {
      for (let trial = 0; trial < 5; trial += 1) {
        const answers = await Effect.runPromise(
          Effect.gen(function* () {
            const lookups = makeProxyLookups();
            const given = yield* Deferred.make<void>();
            yield* lookups.watch(
              "run-1",
              Effect.as(Effect.sleep("2 millis"), [entry(reply)]),
              given,
            );
            return yield* Effect.all(
              [lookups.refuse("run-1"), lookups.refuse("run-1")],
              { concurrency: "unbounded" },
            );
          }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)),
        );
        expect(answers.filter((refused) => refused)).toHaveLength(1);
      }
    }
  });

  test("a read that does not answer is given 3 s, then the verdict is taken unread (n1, G2)", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const lookups = makeProxyLookups();
        const given = yield* Deferred.make<void>();
        yield* lookups.watch("run-1", Effect.never, given);
        const fiber = yield* Effect.forkChild(lookups.refuse("run-1"));
        yield* TestClock.adjust("2999 millis");
        const before = fiber.pollUnsafe();
        yield* TestClock.adjust("1 millis");
        return { before, answer: yield* Fiber.join(fiber) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(outcome.before).toBeUndefined();
    expect(outcome.answer).toBe(false);
  });

  test("a run it does not watch, or no longer does, is not refused", async () => {
    expect(
      await run(Effect.succeed([]), (lookups) =>
        Effect.gen(function* () {
          const other = yield* lookups.refuse("run-2");
          yield* lookups.forget("run-1");
          return [other, yield* lookups.refuse("run-1")];
        }),
      ),
    ).toEqual([false, false]);
  });
});
