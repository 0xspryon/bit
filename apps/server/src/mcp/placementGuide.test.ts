/**
 * The placement guide on a worker session's first `record_observation` (placement guide
 * round, operator 2026-12-22), over real HTTP against a real SQLite file:
 *
 * - the first call of a session records nothing and is answered with the guide; the same
 *   call sent again records;
 * - each session gets its own guide;
 * - a first call bit would refuse anyway (a missing node, a schema error) gets the guide in
 *   place of the refusal, and the refusal comes on the next call;
 * - the guide is no refusal: no `isError`, no `reason`, and nothing the error reporter sends;
 * - it reaches a worker on both harnesses' paths: Claude Code's MCP client posts to the
 *   worker endpoint directly, Pi's bit extension (`harness/piBitTools.extension.ts`) wraps
 *   the same endpoint as `bit_record_observation`.
 *
 * The harness follows `mcp/placement.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Context,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  Redacted,
} from "effect";

import { OBSERVATION_PLACEMENT_GUIDE } from "@bit/contracts";

import {
  reportingLogger,
  type ErrorReporter,
  type ReportedLog,
} from "../errors/reporting";
import bitTools from "../harness/piBitTools.extension";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseWireArgs } from "../persistence/fixtures";
import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import {
  MAX_GUIDED_SESSIONS,
  PLACEMENT_GUIDE_ANSWER,
  makeGuidedSessions,
} from "./placementGuide";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-placement-guide-"));
const databaseFile = join(directory, "hunt.sqlite");

const BASE = "http://127.0.0.1:9";
const HOST = "127.0.0.1:9";

const binding = (n: number) =>
  ({
    _tag: "attempt",
    targetId: "target-1",
    intentId: `intent-${String(n)}`,
    attemptId: `attempt-${String(n)}`,
    harnessSessionId: `ses_${String(n)}`,
    workerId: `worker-${String(n)}`,
  }) as const;

const SESSIONS = [1, 2, 3, 4, 5, 6, 7].map(binding);

const credentialFor = (n: number) => {
  class Issued extends Context.Service<Issued, IssuedCredential>()(
    `test/PlacementGuide${String(n)}`,
  ) {}
  return {
    tag: Issued,
    layer: Layer.effect(
      Issued,
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({ ...binding(n), attemptFence: 0 }),
      ),
    ),
  };
};

const CREDENTIALS = [1, 2, 3, 4, 5, 6, 7].map(credentialFor);

/** What the error reporter was handed, and every log line with its level. */
const reported: ReportedLog[] = [];
const logged: { level: string; message: string }[] = [];
const reporter: ErrorReporter = {
  release: "bit@test",
  environment: "test",
  captureLog: (entry) => {
    reported.push(entry);
  },
  checkIn: () => undefined,
  flush: () => Promise.resolve(true),
  close: () => Promise.resolve(),
};

const hub = Layer.fresh(AttemptEnds.layer);
/** The guided set, handed to the endpoint as `main.ts` hands it the process's one. */
const guidedSet = makeGuidedSessions();

const testLayer = Layer.unwrap(
  Effect.map(AttemptEnds, (ends) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(AttemptEnds, ends),
        placementGuide: guidedSet,
      }),
      ...CREDENTIALS.map((each) => each.layer),
    ),
  ),
).pipe(
  Layer.provideMerge(hub),
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(
    TargetStores.ofStore("target-1").pipe(
      Layer.provide(ObservationStore.layer(databaseFile)),
    ),
  ),
  Layer.provideMerge(ObservationStore.layer(databaseFile)),
  Layer.provide(
    Logger.layer([
      reportingLogger(reporter),
      Logger.make((options) => {
        logged.push({
          level: options.logLevel,
          message: String(
            Array.isArray(options.message)
              ? options.message[0]
              : options.message,
          ),
        });
      }),
    ]),
  ),
);

const runtime = ManagedRuntime.make(testLayer);
const withStore = <A, E>(
  body: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, body));

let url = "";
const bearers: string[] = [];

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      for (const each of SESSIONS)
        yield* store.seedAttempt({
          ...each,
          goalId: "goal-1",
          goal: "Admin routes are guarded.",
          harnessInstanceId: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          modelOptions: null,
          question: `Question of ${each.intentId}.`,
        });
      url = (yield* ControlPlaneEndpoint).mcpUrl;
      for (const each of CREDENTIALS)
        bearers.push(Redacted.value((yield* each.tag).token));
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly isError: boolean;
  readonly text: string;
}

/** A `tools/call` as Claude Code's MCP client sends it: straight to the worker endpoint. */
const call = async (
  name: string,
  args: Record<string, unknown>,
  bearer: string,
): Promise<Answer> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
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

/** A negative observation (no triage) on `/api/admin/users`, placed on `node`. */
const observation = (operationId: string, node?: string) => {
  const args = multiCaseWireArgs({
    operation_id: operationId,
    outcome: "negative",
    requests: [],
    assets: [
      { url: `${BASE}/api/admin/users`, method: "GET", relation: "tested" },
    ],
  });
  if (node === undefined) delete args["node"];
  else args["node"] = node;
  return args;
};

const recordedBy = (attemptId: string) =>
  withStore((store) =>
    store
      .observationsForGoal("goal-1")
      .pipe(
        Effect.map(
          (all) =>
            all.filter((each) => each.provenance.attemptId === attemptId)
              .length,
        ),
      ),
  );

/** How a reply reads: the guide, a refusal, or a recorded observation. */
const kind = (answer: Answer): string =>
  answer.text === PLACEMENT_GUIDE_ANSWER
    ? `guide${answer.isError ? " (isError)" : ""}`
    : answer.isError
      ? "refused"
      : "recorded";

describe("the guide's text", () => {
  test("it starts with nothing recorded, the resend and every API type's example, and adds the contrast rule", () => {
    expect(PLACEMENT_GUIDE_ANSWER).toStartWith("Nothing was recorded yet.");
    expect(PLACEMENT_GUIDE_ANSWER).toContain(
      "It is guidance, not an error: there is nothing to report or work around.",
    );
    expect(PLACEMENT_GUIDE_ANSWER).toContain(
      "send the same call again under the same operation_id, changing node if the guide changes your mind",
    );
    const guide = OBSERVATION_PLACEMENT_GUIDE.replace(/\s+/g, " ");
    for (const needle of [
      "the lowest node that still covers everything the claim says",
      "One property per observation.",
      'A claim that contrasts members ("X does it, Y doesn\'t") is two observations, one per side, each on its own lowest node.',
      "What the request reached behind that node takes no node. It goes in connections of the same call",
      "A cookie or a header hangs under the host",
      "A query, body or path parameter hangs under the operation",
      "exist on the tree only when the asset entry names its operation",
      "placed on <node>: covers N endpoints, you tested M",
      "move_observation(observation_id, node)",
      "→ <host>/files.",
      "→ DELETE <host>/v1/orders/{id}.",
      "→ GET <host>/login query: redirect",
      "POST <host>/graphql graphql:Query.",
      "POST <host>/graphql graphql:Query.invoices body: userId",
      "POST <host>/rpc jsonrpc:files",
      "<host> grpc:/acme.inventory.v1.StockService/Adjust",
      "<host>/rpc-web grpc:/acme.inventory.v1.StockService",
      "POST <host>/mcp mcp:tools/call read_file",
    ])
      expect(guide).toContain(needle);
  });

  test("none of its examples is one of the measurement lab's six behaviours", () => {
    const guide = OBSERVATION_PLACEMENT_GUIDE.toLowerCase();
    for (const lab of [
      "x-staff-token",
      "staff",
      "/internal",
      "search",
      "reflect",
      "mutation",
      "session",
      "billing",
      "audit",
      "vault",
      "pin",
    ])
      expect(`${lab}: ${String(guide.includes(lab))}`).toBe(`${lab}: false`);
  });
});

describe("the first record_observation of a worker session (placement guide round)", () => {
  test("records nothing and returns the guide; the same call sent again records", async () => {
    const [bearer = ""] = bearers;
    const node = `${HOST}/api/admin`;
    const first = await call(
      "record_observation",
      observation("op-1", node),
      bearer,
    );
    expect(kind(first)).toBe("guide");
    expect(await recordedBy("attempt-1")).toBe(0);
    const again = await call(
      "record_observation",
      observation("op-1", node),
      bearer,
    );
    expect(again.isError ? again.text : kind(again)).toBe("recorded");
    expect(again.text).toContain(`placed on ${node}`);
    expect(await recordedBy("attempt-1")).toBe(1);
    // And every later call too.
    const later = await call(
      "record_observation",
      observation("op-2", node),
      bearer,
    );
    expect(later.isError ? later.text : kind(later)).toBe("recorded");
    expect(await recordedBy("attempt-1")).toBe(2);
  });

  test("a second session gets its own guide, though the first has seen it", async () => {
    const bearer = bearers[1] ?? "";
    const first = await call(
      "record_observation",
      observation("op-1", `${HOST}/api/admin`),
      bearer,
    );
    expect(kind(first)).toBe("guide");
    expect(await recordedBy("attempt-2")).toBe(0);
    const again = await call(
      "record_observation",
      observation("op-1", `${HOST}/api/admin`),
      bearer,
    );
    expect(again.isError ? again.text : kind(again)).toBe("recorded");
  });

  test("a first call bit would refuse — no node, or a schema error — gets the guide in place of the refusal; the refusal comes next", async () => {
    const bearer = bearers[2] ?? "";
    // No node, which the tool refuses with the nodes it takes.
    const first = await call("record_observation", observation("op-1"), bearer);
    expect(kind(first)).toBe("guide");
    const refused = await call(
      "record_observation",
      observation("op-1"),
      bearer,
    );
    expect(kind(refused)).toBe("refused");
    expect(refused.text).toContain("it needs node");
    expect(await recordedBy("attempt-3")).toBe(0);

    // A schema error — no outcome — which the decoder refuses before any handler runs.
    const schemaBearer = bearers[3] ?? "";
    const broken = observation("op-1", `${HOST}/api/admin`);
    delete broken["outcome"];
    const guided = await call("record_observation", broken, schemaBearer);
    expect(kind(guided)).toBe("guide");
    const decoded = await call("record_observation", broken, schemaBearer);
    expect(kind(decoded)).toBe("refused");
    expect(decoded.text).not.toBe(PLACEMENT_GUIDE_ANSWER);
  });

  test("the guide counts as no refusal: no isError, no reason, an Info line and nothing reported", async () => {
    const before = reported.length;
    const linesBefore = logged.length;
    const bearer = bearers[4] ?? "";
    const first = await call(
      "record_observation",
      observation("op-1", `${HOST}/api/admin`),
      bearer,
    );
    expect(kind(first)).toBe("guide");
    expect(first.text).not.toContain('"reason"');
    expect(reported.slice(before)).toEqual([]);
    expect(
      logged
        .slice(linesBefore)
        .filter((line) => line.message.includes("placement guide"))
        .map((line) => line.level),
    ).toEqual(["Info"]);
  });

  test("only record_observation is gated: a session's first call of another tool goes through, and its first record still gets the guide", async () => {
    const bearer = bearers[6] ?? "";
    const assets = await call("list_assets", {}, bearer);
    expect(assets.text).not.toBe(PLACEMENT_GUIDE_ANSWER);
    expect(assets.isError).toBe(false);
    const first = await call(
      "record_observation",
      observation("op-1", `${HOST}/api/admin`),
      bearer,
    );
    expect(kind(first)).toBe("guide");
    expect(await recordedBy("attempt-7")).toBe(0);
  });
});

describe("on Pi's path: the bit extension's bit_record_observation", () => {
  interface PiTool {
    name: string;
    execute: (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<{ content: { type: string; text?: string }[] }>;
  }
  const KEPT = Symbol.for("bit.piBitTools.endpoint");

  test("the first call reaches the model as the guide, not a thrown tool error; the second records", async () => {
    // A session of its own: Pi's session holds one attempt's credential.
    const fresh = bearers[5] ?? "";
    const tools: PiTool[] = [];
    (globalThis as { [KEPT]?: unknown })[KEPT] = { url, token: fresh };
    try {
      await bitTools({
        registerTool: (tool: PiTool) => tools.push(tool),
      } as never);
      const record = tools.find(
        (tool) => tool.name === "bit_record_observation",
      );
      if (record === undefined) throw new Error("no bit_record_observation");
      const args = observation("op-1", `${HOST}/api/admin`);
      const first = await record.execute(
        "call_1",
        args,
        undefined,
        undefined,
        undefined,
      );
      expect(first.content.map((part) => part.text ?? "").join("\n")).toBe(
        PLACEMENT_GUIDE_ANSWER,
      );
      expect(await recordedBy("attempt-6")).toBe(0);
      const again = await record.execute(
        "call_2",
        args,
        undefined,
        undefined,
        undefined,
      );
      expect(again.content[0]?.text ?? "").toContain(
        `placed on ${HOST}/api/admin`,
      );
      expect(await recordedBy("attempt-6")).toBe(1);
    } finally {
      delete (globalThis as { [KEPT]?: unknown })[KEPT];
    }
  });
});

describe("the guided set (in memory, bounded)", () => {
  const caller = (n: number, fence = 0, session = `ses_${String(n)}`) => ({
    ...binding(n),
    harnessSessionId: session,
    callerScope: `target-1/attempt/attempt-${String(n)}`,
    attemptFence: fence,
  });

  test("once per session; a new attempt, a new fence or a new harness session is guided again", () => {
    const guided = makeGuidedSessions();
    expect(guided.firstRecord(caller(1))).toBe(true);
    expect(guided.firstRecord(caller(1))).toBe(false);
    expect(guided.firstRecord(caller(2))).toBe(true);
    expect(guided.firstRecord(caller(1, 1))).toBe(true);
    expect(guided.firstRecord(caller(1, 0, "ses_replacement"))).toBe(true);
  });

  test("rearm forgets every session of one attempt, and only that attempt's", () => {
    const guided = makeGuidedSessions();
    guided.firstRecord(caller(1));
    guided.firstRecord(caller(1, 1));
    guided.firstRecord(caller(2));
    // attempt-1 must not match attempt-10 by prefix.
    guided.firstRecord({ ...caller(10), attemptId: "attempt-10" });
    expect(guided.rearm("attempt-1")).toBe(2);
    expect(guided.firstRecord(caller(1))).toBe(true);
    expect(guided.firstRecord(caller(1, 1))).toBe(true);
    expect(guided.firstRecord(caller(2))).toBe(false);
    expect(guided.firstRecord({ ...caller(10), attemptId: "attempt-10" })).toBe(
      false,
    );
    expect(guided.rearm("attempt-9")).toBe(0);
  });

  test("past its bound the oldest session is forgotten, and guided once more", () => {
    expect(MAX_GUIDED_SESSIONS).toBeGreaterThan(256);
    const guided = makeGuidedSessions(2);
    expect(guided.firstRecord(caller(1))).toBe(true);
    expect(guided.firstRecord(caller(2))).toBe(true);
    expect(guided.firstRecord(caller(3))).toBe(true);
    expect(guided.firstRecord(caller(2))).toBe(false);
    expect(guided.firstRecord(caller(1))).toBe(true);
  });
});
