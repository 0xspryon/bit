/**
 * The proxy-lookup guard (Follow-ups F, A): which sessions are refused a `proxy_unreachable`,
 * and that each is refused once at most.
 */
import { describe, expect, test } from "bun:test";

import { Deferred, Effect } from "effect";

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
