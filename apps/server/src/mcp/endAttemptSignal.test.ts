/**
 * `end_attempt` announces its committed end (bug-forge C3 fix 2, M1), over real HTTP against a
 * real SQLite file.
 *
 * The run supervisor ends a worker's session after its end. It used to learn of the end only
 * from the worker's own narration, which never carries a Claude Code sub-agent's calls: an end
 * a sub-agent made went unseen, and the worker carried on for 70 s. The trigger is now the
 * write itself — the worker endpoint publishes on {@link AttemptEnds} once the row's
 * transaction commits, whoever made the call. What this file pins is that boundary: a new end
 * is announced once, with its target and attempt; a retry under its operation id (a replay,
 * nothing new written) and a refused call (nothing written) are not.
 *
 * The harness follows `mcp/recordAsset.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  PubSub,
  Redacted,
} from "effect";

import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds, type AttemptEndRecorded } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";
import { ControlPlaneEndpoint } from "../http/controlPlane";

const directory = mkdtempSync(join(tmpdir(), "bit-end-attempt-signal-"));
const databaseFile = join(directory, "hunt.sqlite");

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;

class TestCredential extends Context.Service<
  TestCredential,
  IssuedCredential
>()("test/EndAttemptSignalCredential") {
  static readonly layer = Layer.effect(
    TestCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...BINDING, attemptFence: 0 }),
    ),
  );
}

/** The hub as the composition root builds it, handed to the endpoint as `main.ts` does. */
const hub = Layer.fresh(AttemptEnds.layer);

const testLayer = Layer.unwrap(
  Effect.map(AttemptEnds, (ends) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(AttemptEnds, ends),
      }),
      TestCredential.layer,
    ),
  ),
).pipe(
  Layer.provideMerge(hub),
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(
    TargetStores.ofStore(BINDING.targetId).pipe(
      Layer.provide(ObservationStore.layer(databaseFile)),
    ),
  ),
  Layer.provideMerge(ObservationStore.layer(databaseFile)),
);

const runtime = ManagedRuntime.make(testLayer);

let url = "";
let token = "";
/** Every end the hub carried, in order. */
const announced: AttemptEndRecorded[] = [];

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      yield* store.seedAttempt({
        ...BINDING,
        goalId: "goal-1",
        goal: "Coupons are single use.",
        question: "Can SAVE10 be redeemed twice?",
        harnessInstanceId: "claude-code",
        providerId: "anthropic",
        modelId: "claude-haiku-4-5",
        modelOptions: null,
      });
      const endpoint = yield* ControlPlaneEndpoint;
      url = endpoint.mcpUrl;
      token = Redacted.value((yield* TestCredential).token);
    }),
  );
  // Subscribed before any call, as the supervisor is from its layer's construction.
  const subscribed = Promise.withResolvers<void>();
  runtime.runFork(
    Effect.scoped(
      Effect.flatMap(AttemptEnds, (ends) =>
        Effect.flatMap(PubSub.subscribe(ends.published), (subscription) =>
          Effect.andThen(
            Effect.sync(() => {
              subscribed.resolve();
            }),
            Effect.forever(
              Effect.flatMap(PubSub.take(subscription), (end) =>
                Effect.sync(() => {
                  announced.push(end);
                }),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await subscribed.promise;
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

const endAttempt = async (
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly text: string }> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "end_attempt",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name: "end_attempt",
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  return {
    isError: body.result?.isError === true || body.error !== undefined,
    text: body.error?.message ?? body.result?.content?.[0]?.text ?? "",
  };
};

/** Lets the hub's subscriber take what was published. */
const settle = () => Bun.sleep(50);

describe("end_attempt announces its end once it is committed (bug-forge C3 fix 2, M1)", () => {
  test("a refused call writes nothing and announces nothing", async () => {
    const refused = await endAttempt({
      operation_id: "end-1",
      reason: "No verdict given.",
      handoff_summary: "Tried POST /redeem twice.",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("verdict is missing");
    await settle();
    expect(announced).toHaveLength(0);
  });

  test("a new end is announced once, with its target and attempt; a retry under its operation id is not", async () => {
    const first = await endAttempt({
      operation_id: "end-2",
      verdict: "negative",
      reason: "Both redemptions were refused 409.",
      handoff_summary: "Tried POST /redeem twice: 409 both times.",
    });
    expect(first.isError).toBe(false);
    await settle();
    expect(announced).toEqual([
      { targetId: BINDING.targetId, attemptId: BINDING.attemptId },
    ]);
    const again = await endAttempt({
      operation_id: "end-2",
      verdict: "negative",
      reason: "Both redemptions were refused 409.",
      handoff_summary: "Tried POST /redeem twice: 409 both times.",
    });
    expect(again.isError).toBe(false);
    expect(again.text).toContain('"replayed":true');
    // A second end under another id is refused: an attempt ends once.
    const second = await endAttempt({
      operation_id: "end-3",
      verdict: "inconclusive",
      reason: "Changed my mind.",
      handoff_summary: "Tried POST /redeem twice.",
    });
    expect(second.isError).toBe(true);
    await settle();
    expect(announced).toHaveLength(1);
  });
});
