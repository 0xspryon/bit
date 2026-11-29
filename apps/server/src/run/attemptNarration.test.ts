/**
 * One worker attempt's conversation, replayed for the attempt transcript page (bug-forge C1):
 * the four answers a round's replay gives, every item the attempt's, and bit's own messages
 * shown by their framing rather than with the tag around them.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import { wrapBitMessage } from "@bit/prompts";

import type { MessageEntry } from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import { HarnessResolver } from "../harness/resolver";
import { STUB_INSTANCE, stubHarness } from "../harness/stubHarness";

import { attemptNarration } from "./attemptNarration";

type Said = Pick<MessageEntry, "type" | "text" | "error"> &
  Partial<MessageEntry>;

const filled = (entry: Said): MessageEntry => ({
  parts: [],
  model: undefined,
  at: undefined,
  ...entry,
});

const read = (
  over: {
    readonly harnessSessionId?: string | null;
    readonly harnessInstanceId?: string | null;
    readonly running?: boolean;
    readonly limit?: number;
  },
  messages: () => Effect.Effect<readonly Said[], HarnessTransportError> = () =>
    Effect.succeed([]),
) =>
  Effect.runPromise(
    attemptNarration({
      resolver: HarnessResolver.fromEntries([
        {
          instance: STUB_INSTANCE,
          harness: stubHarness({
            messages: () =>
              Effect.map(messages(), (entries) => entries.map(filled)),
          }),
        },
      ]),
      attemptId: "att_1",
      harnessSessionId:
        over.harnessSessionId === undefined ? "ses_1" : over.harnessSessionId,
      harnessInstanceId:
        over.harnessInstanceId === undefined
          ? STUB_INSTANCE.instanceId
          : over.harnessInstanceId,
      running: over.running ?? false,
      ...(over.limit === undefined ? {} : { limit: over.limit }),
    }),
  );

describe("an attempt the harness still holds", () => {
  test("comes back as the attempt's own chat items, bit's brief by its framing", async () => {
    const brief = wrapBitMessage({
      kind: "worker-attempt",
      framing: "Test whether the cart trusts the price field.",
    });
    const answer = await read({}, () =>
      Effect.succeed([
        { type: "user", text: brief, error: undefined },
        { type: "assistant", text: "Looking at the cart.", error: undefined },
      ]),
    );
    expect(answer.source).toBe("harness");
    expect(answer.ephemeral).toBe(true);
    expect(answer.items.length).toBe(2);
    expect(answer.items.every((item) => item.attemptId === "att_1")).toBe(true);
    const said = answer.items.map((item) => item.body).join("\n");
    expect(said).toContain("Test whether the cart trusts the price field.");
    expect(said).not.toContain("<bit_message");
    expect(said).toContain("Looking at the cart.");
  });

  test("a long one is shortened and says so", async () => {
    const answer = await read({ limit: 1 }, () =>
      Effect.succeed([
        { type: "assistant", text: "one", error: undefined },
        { type: "assistant", text: "two", error: undefined },
      ]),
    );
    expect(answer.items.length).toBe(1);
    expect(answer.truncated).toBe(true);
    expect(answer.note).toContain("Shortened");
  });
});

describe("an attempt with nothing to show says which nothing", () => {
  test("no session and running: pending; no session and settled: none", async () => {
    expect((await read({ harnessSessionId: null, running: true })).source).toBe(
      "pending",
    );
    expect((await read({ harnessSessionId: null })).source).toBe("none");
  });

  test("an empty session: pending while it runs, none after", async () => {
    expect((await read({ running: true })).source).toBe("pending");
    expect((await read({})).source).toBe("none");
  });

  test("a session the harness deleted, or an instance not configured here: forgotten", async () => {
    const deleted = await read({}, () =>
      Effect.fail(
        new HarnessTransportError({
          operation: "messages",
          status: 404,
          tag: undefined,
          detail: "no such session",
          cause: undefined,
        }),
      ),
    );
    expect(deleted.source).toBe("forgotten");
    expect(deleted.note).toContain("no longer holds");
    const foreign = await read({ harnessInstanceId: "elsewhere" });
    expect(foreign.source).toBe("forgotten");
    expect(foreign.note).toContain("'elsewhere'");
  });
});
