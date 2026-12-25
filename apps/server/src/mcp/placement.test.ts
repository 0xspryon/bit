/**
 * Where an observation's claim sits on the surface tree (round ptree), over real HTTP
 * against a real SQLite file:
 *
 * - `record_observation` names the node its claim is about. A call that lists assets
 *   without one is refused, and nothing is filled in from the intent. Only a node on the
 *   path of a url the call lists is taken; anything else is refused with the nodes it takes.
 * - The receipt says where it went: `placed on <node>: covers N endpoints, you tested M`.
 * - `move_observation` changes the node and nothing else, only for the harness session that
 *   recorded it while its attempt runs (a resumed session keeps it), and writes
 *   `observation.moved`.
 * - Every read of observations by node reads the placement: the node read, the ancestor
 *   read from a child, the Surface graph's sheet and tree, and the Observations panel.
 *
 * The harness follows `mcp/knownQuestions.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, Effect, Layer, ManagedRuntime, Redacted } from "effect";

import {
  OBSERVATION_NODE_DESCRIPTION,
  eventGroupOf,
  eventLabel,
  placementLine,
} from "@bit/contracts";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { surfaceNodeRecords } from "../http/surfaceGraphViews";
import { multiCaseInput, multiCaseWireArgs } from "../persistence/fixtures";
import { ObservationStore, type AttemptCaller } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-placement-"));
const databaseFile = join(directory, "hunt.sqlite");

const HOST = "127.0.0.1:9";
const BASE = "http://127.0.0.1:9";

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_one",
  workerId: "worker-1",
} as const;

/** Another worker of the same goal, in its own session. */
const OTHER = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-2",
  attemptId: "attempt-2",
  harnessSessionId: "ses_two",
  workerId: "worker-2",
} as const;

/** The first worker's session resumed under a new attempt, after a pause. */
const RESUMED = {
  ...BINDING,
  attemptId: "attempt-1b",
} as const;

const credentialFor = (
  binding: typeof BINDING | typeof OTHER | typeof RESUMED,
  name: string,
) => {
  class Issued extends Context.Service<Issued, IssuedCredential>()(
    `test/Placement${name}`,
  ) {}
  return {
    tag: Issued,
    layer: Layer.effect(
      Issued,
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({ ...binding, attemptFence: 0 }),
      ),
    ),
  };
};

const ONE = credentialFor(BINDING, "One");
const TWO = credentialFor(OTHER, "Two");
const ONE_RESUMED = credentialFor(RESUMED, "OneResumed");

const hub = Layer.fresh(AttemptEnds.layer);

const testLayer = Layer.unwrap(
  Effect.map(AttemptEnds, (ends) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(AttemptEnds, ends),
      }),
      ONE.layer,
      TWO.layer,
      ONE_RESUMED.layer,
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
const withStore = <A, E>(
  body: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, body));

let url = "";
let one = "";
let two = "";
let resumed = "";

const SEED = {
  goalId: "goal-1",
  goal: "Admin routes are guarded.",
  harnessInstanceId: "claude-code",
  providerId: "anthropic",
  modelId: "claude-haiku-4-5",
  modelOptions: null,
} as const;

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      for (const binding of [BINDING, OTHER])
        yield* store.seedAttempt({
          ...binding,
          ...SEED,
          question: `Question of ${binding.intentId}.`,
        });
      const endpoint = yield* ControlPlaneEndpoint;
      url = endpoint.mcpUrl;
      one = Redacted.value((yield* ONE.tag).token);
      two = Redacted.value((yield* TWO.tag).token);
      resumed = Redacted.value((yield* ONE_RESUMED.tag).token);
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
  readonly data: Record<string, unknown>;
}

const call = async (
  name: string,
  args: Record<string, unknown>,
  bearer = one,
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
    result?: {
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    error?: { message?: string };
  };
  const text = body.error?.message ?? body.result?.content?.[0]?.text ?? "";
  return {
    isError: body.result?.isError === true || body.error !== undefined,
    text,
    data:
      body.result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

/** A negative observation (no triage) linking the assets given, placed on `node`. */
const observation = (
  operationId: string,
  assets: readonly Record<string, unknown>[],
  node?: string,
) => {
  const args = multiCaseWireArgs({
    operation_id: operationId,
    outcome: "negative",
    requests: [],
    assets: [...assets],
  });
  if (node === undefined) delete args["node"];
  else args["node"] = node;
  return args;
};

const tested = (path: string, method = "GET", extra = {}) => ({
  url: `${BASE}${path}`,
  method,
  relation: "tested",
  ...extra,
});

const ADMIN_ASSETS = [
  tested("/api/admin/users"),
  tested("/api/admin/settings"),
  { ...tested("/api/me"), relation: "used" },
];

const count = () =>
  withStore((store) =>
    store
      .observationsForGoal("goal-1")
      .pipe(Effect.map((observations) => observations.length)),
  );

/** The observation ids a node read of `path` returns. */
const onNode = async (path: string): Promise<readonly string[]> => {
  const answer = await call("read_node_observations", { path });
  expect(answer.isError ? answer.text : "read").toBe("read");
  return (answer.data["observations"] as { observation_id: string }[]).map(
    (line) => line.observation_id,
  );
};

/** The ancestor read from `path`: each observation id with the node it is on. */
const above = async (path: string): Promise<readonly string[]> => {
  const answer = await call("read_ancestor_observations", { path });
  expect(answer.isError ? answer.text : "read").toBe("read");
  return (
    answer.data["observations"] as { observation_id: string; node: string }[]
  ).map((line) => `${line.observation_id} @ ${line.node}`);
};

const placedOn = (observationId: string) =>
  withStore((store) => store.observationPlacement(observationId));

/** One observation as the store reads it back: what a move must leave alone. */
const stored = (observationId: string) =>
  withStore((store) =>
    store
      .observationsForGoal("goal-1")
      .pipe(
        Effect.map((all) =>
          JSON.stringify(
            all.find((each) => each.observationId === observationId),
          ),
        ),
      ),
  );

/** Its asset links as the Observations panel reads them: each asset with the node it is on. */
const links = (observationId: string) =>
  withStore((store) =>
    store
      .targetObservationDetail(observationId)
      .pipe(Effect.map((detail) => JSON.stringify(detail?.assets))),
  );

let overviewId = "";
let adminId = "";

describe("the node field teaches the rule (round ptree)", () => {
  test("the description gives the lowest-covering-node rule and the path rule, and says the first record returns the guide instead of examples (placement guide round)", () => {
    expect(OBSERVATION_NODE_DESCRIPTION).toContain(
      "the lowest node that still covers everything your claim says",
    );
    expect(OBSERVATION_NODE_DESCRIPTION).toContain(
      "Only a node on the path of a URL you list here is accepted",
    );
    expect(OBSERVATION_NODE_DESCRIPTION).toContain(
      "Required whenever you list assets",
    );
    expect(OBSERVATION_NODE_DESCRIPTION).toContain(
      "The first record_observation of your session returns a guide to placement before anything is recorded.",
    );
    expect(OBSERVATION_NODE_DESCRIPTION).not.toContain("→");
    expect(OBSERVATION_NODE_DESCRIPTION).not.toContain("highest");
    expect(OBSERVATION_NODE_DESCRIPTION.split("\n")).toHaveLength(2);
  });

  test("the advertised schema carries it on record_observation, and move_observation is a worker tool", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
        authorization: `Bearer ${one}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const body = (await response.json()) as {
      result?: {
        tools?: {
          name: string;
          inputSchema: {
            properties?: Record<string, { description?: string }>;
          };
        }[];
      };
    };
    const tools = body.result?.tools ?? [];
    const record = tools.find((each) => each.name === "record_observation");
    expect(record?.inputSchema.properties?.["node"]?.description).toContain(
      "the lowest node that still covers everything your claim says",
    );
    expect(tools.map((each) => each.name)).toContain("move_observation");
  });
});

describe("record_observation places the claim (round ptree)", () => {
  test("another worker records on an operation under /api/admin", async () => {
    const answer = await call(
      "record_observation",
      observation(
        "op-overview",
        [tested("/api/admin/overview")],
        `GET ${HOST}/api/admin/overview`,
      ),
      two,
    );
    expect(answer.isError ? answer.text : "recorded").toBe("recorded");
    overviewId = String(answer.data["observation_id"]);
    expect(answer.data["placed"]).toBe(
      placementLine({
        path: `GET ${HOST}/api/admin/overview`,
        covers: 1,
        tested: 1,
        observationId: overviewId,
      }),
    );
  });

  test("assets without a node are refused with the nodes it takes; nothing is filled in from the intent", async () => {
    const before = await count();
    const answer = await call(
      "record_observation",
      observation("op-admin", ADMIN_ASSETS),
    );
    expect(answer.isError).toBe(true);
    expect(answer.data["reason"]).toBe("invalid");
    const detail = String(answer.data["detail"]);
    expect(detail).toContain("needs node");
    for (const path of [
      HOST,
      `${HOST}/api`,
      `${HOST}/api/admin`,
      `${HOST}/api/admin/users`,
      `GET ${HOST}/api/admin/users`,
      `GET ${HOST}/api/admin/settings`,
      `GET ${HOST}/api/me`,
    ])
      expect(detail).toContain(`\n- ${path}`);
    expect(await count()).toBe(before);
  });

  test("a node off the call's url paths is refused with the nodes it takes, and nothing is written", async () => {
    const before = await count();
    for (const node of [
      // A sibling the call never listed: on the tree, not on this call's paths.
      `GET ${HOST}/api/admin/overview`,
      `${HOST}/app`,
      // A member the call does not name.
      `GET ${HOST}/api/admin/users query: id`,
    ]) {
      const answer = await call(
        "record_observation",
        observation("op-admin", ADMIN_ASSETS, node),
      );
      expect(answer.isError).toBe(true);
      expect(answer.data["reason"]).toBe("invalid");
      const detail = String(answer.data["detail"]);
      expect(detail).toContain(`node '${node}' is not on the path`);
      expect(detail).toContain(`\n- ${HOST}/api/admin`);
    }
    expect(await count()).toBe(before);
  });

  test("a namespace on the way down is taken; the receipt counts its endpoints and the ones tested", async () => {
    const answer = await call(
      "record_observation",
      observation("op-admin", ADMIN_ASSETS, `${HOST}/api/admin`),
    );
    expect(answer.isError ? answer.text : "recorded").toBe("recorded");
    adminId = String(answer.data["observation_id"]);
    // Three operations under /api/admin (overview, users, settings); two of them tested.
    // /api/me was only used, and is not under the node anyway.
    expect(answer.data["placed"]).toBe(
      `placed on ${HOST}/api/admin: covers 3 endpoints, you tested 2. If that is not the level your claim holds for, move it with move_observation(observation_id: "${adminId}", node: <the node it holds for>).`,
    );
    expect(await placedOn(adminId)).toBe(`${HOST}/api/admin`);
  });

  test("a member the call names is taken, and covers its operation", async () => {
    const answer = await call(
      "record_observation",
      observation(
        "op-article",
        [tested("/app/article", "GET", { members: ["query: search"] })],
        `GET ${HOST}/app/article query: search`,
      ),
    );
    expect(answer.isError ? answer.text : "recorded").toBe("recorded");
    expect(String(answer.data["placed"])).toStartWith(
      `placed on GET ${HOST}/app/article query: search: covers 1 endpoint, you tested 1.`,
    );
  });

  test("the host is taken, and an endpoint's raw path names the node it hangs on", async () => {
    const host = await call(
      "record_observation",
      observation("op-host", [tested("/api/orders/17")], HOST),
    );
    expect(host.isError ? host.text : "recorded").toBe("recorded");
    expect(String(host.data["placed"])).toStartWith(
      `placed on ${HOST}: covers`,
    );
    const raw = await call(
      "record_observation",
      observation(
        "op-raw",
        [tested("/api/orders/18")],
        `GET ${HOST}/api/orders/18`,
      ),
    );
    expect(raw.isError ? raw.text : "recorded").toBe("recorded");
    expect(String(raw.data["placed"])).toStartWith(
      `placed on GET ${HOST}/api/orders/{id}: covers 1 endpoint, you tested 1.`,
    );
  });

  test("the store writes no placement for an observation sent without a node: no default from the intent", async () => {
    const paths = await withStore((store) => store.intentNodePaths("intent-1"));
    // The intent names a node the store could have defaulted to.
    expect(paths.length).toBeGreaterThan(0);
    const caller: AttemptCaller = {
      ...BINDING,
      callerScope: "target-1/attempt-1",
      attemptFence: 0,
    };
    const written = await withStore((store) =>
      store.recordObservation(
        caller,
        multiCaseInput({
          operationId: "op-store-no-node",
          outcome: "negative",
          assets: [
            {
              url: `${BASE}/api/admin/users`,
              method: "GET",
              relation: "tested",
            },
          ],
        }),
      ),
    );
    expect(written.placed).toBeUndefined();
    expect(await placedOn(written.observationId)).toBeNull();
  });
});

describe("record_observation carries connections (contexts2)", () => {
  const WAY_IN = "GET 127.0.0.1:9/api/admin/users";
  const room = {
    via: WAY_IN,
    kind: "internal_service",
    name: "print room",
    address: "http://127.0.0.1:4310",
    shows: "not_reached",
  };
  const send = (
    operationId: string,
    connections: unknown,
    more: Record<string, unknown> = {},
  ) =>
    call("record_observation", {
      ...observation(operationId, [tested("/api/admin/users")], WAY_IN),
      connections,
      ...more,
    });

  test("the receipt gives each one's context; the id is what a later call names it by; a retry answers the same", async () => {
    const first = await send("op-reached-1", [room]);
    expect(first.isError ? first.text : "recorded").toBe("recorded");
    const [made] = first.data["connections"] as Record<string, unknown>[];
    expect(made).toEqual({
      context: expect.stringMatching(/^ctx_/),
      kind: "internal_service",
      name: "print room",
      created: true,
    });
    const again = await send("op-reached-1", [room]);
    expect(again.data["connections"]).toEqual(first.data["connections"]);
    const second = await send("op-reached-2", [
      { via: WAY_IN, context: made?.["context"], shows: "not_reached" },
    ]);
    expect(second.isError ? second.text : "recorded").toBe("recorded");
    expect(second.data["connections"]).toEqual([{ ...made, created: false }]);
  });

  test("null and an empty list are none, and the receipt then says nothing of them", async () => {
    for (const [id, connections] of [
      ["op-none-1", null],
      ["op-none-2", []],
    ] as const) {
      const answer = await send(id, connections);
      expect(answer.isError ? answer.text : "recorded").toBe("recorded");
      expect("connections" in answer.data).toBe(false);
      expect("connections_left_out" in answer.data).toBe(false);
    }
  });

  test("a refusal is one sentence that says which connection and that nothing was recorded", async () => {
    const before = await count();
    const answer = await send("op-reached-bad", [
      { ...room, via: "GET elsewhere.test/api" },
    ]);
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("connections[0]");
    expect(answer.text).toContain("Nothing was recorded");
    expect(await count()).toBe(before);
  });
});

describe("every read by node reads the placement (round ptree)", () => {
  test("the node read of /api/admin returns it; the operations it tested still do", async () => {
    expect(await onNode(`${HOST}/api/admin`)).toEqual([adminId]);
    expect(await onNode(`GET ${HOST}/api/admin/users`)).toContain(adminId);
  });

  test("the ancestor read from a child it never called returns it, on /api/admin", async () => {
    expect(await above(`GET ${HOST}/api/admin/overview`)).toContain(
      `${adminId} @ ${HOST}/api/admin`,
    );
  });

  test("the goal's structure (read_surface, the briefing, a node read's below) counts it on /api/admin", async () => {
    const structure = await withStore((store) =>
      store.surfaceStructure("goal-1"),
    );
    const admin = structure.find((node) => node.path === `${HOST}/api/admin`);
    expect(admin?.observations).toBe(1);
  });

  test("the Surface graph's sheet and tree, and the Observations panel, read it too", async () => {
    const sheet = await withStore((store) =>
      surfaceNodeRecords(store, "target-1", "goal-1", `${HOST}/api/admin`),
    );
    expect(sheet.observations.map((each) => each.observationId)).toEqual([
      adminId,
    ]);
    const tree = await withStore((store) => store.surfaceTree("target-1"));
    const admin = tree.find((node) => node.path === `${HOST}/api/admin`);
    expect(admin?.observations).toBe(1);
    const detail = await withStore((store) =>
      store.targetObservationDetail(adminId),
    );
    expect(detail?.placedOn).toBe(`${HOST}/api/admin`);
  });
});

describe("move_observation (round ptree)", () => {
  test("the session that recorded it moves it: only the node changes, and the move is an event", async () => {
    const before = await stored(adminId);
    const linksBefore = await links(adminId);
    const answer = await call("move_observation", {
      observation_id: adminId,
      node: `${HOST}/api`,
    });
    expect(answer.isError ? answer.text : "moved").toBe("moved");
    expect(answer.data["from"]).toBe(`${HOST}/api/admin`);
    expect(answer.data["to"]).toBe(`${HOST}/api`);
    // Under /api: overview, users, settings, me and orders/{id}; users and settings tested.
    expect(answer.data["placed"]).toBe(
      placementLine({
        path: `${HOST}/api`,
        covers: 5,
        tested: 2,
        observationId: adminId,
      }),
    );
    // The claim, outcome, evidence, links and triage read back exactly as before.
    expect(await stored(adminId)).toBe(before);
    // Its asset links stay where they were: the operations it tested still read it.
    expect(await links(adminId)).toBe(linksBefore);
    expect(await onNode(`GET ${HOST}/api/admin/users`)).toContain(adminId);
    expect(await placedOn(adminId)).toBe(`${HOST}/api`);
    expect(await onNode(`${HOST}/api/admin`)).toEqual([]);
    expect(await onNode(`${HOST}/api`)).toEqual([adminId]);
    const events = await withStore((store) =>
      store.eventsPage({ groups: ["observations"], page: 1, pageSize: 50 }),
    );
    const moved = events.events.filter(
      (each) => each.kind === "observation.moved",
    );
    expect(moved.map((each) => each.payload)).toEqual([
      { observationId: adminId, from: `${HOST}/api/admin`, to: `${HOST}/api` },
    ]);
    expect(eventLabel("observation.moved")).toBe("Observation moved");
    expect(eventGroupOf("observation.moved")).toBe("observations");
  });

  test("a node off its stored url paths is refused with the nodes it takes; nothing moves", async () => {
    const answer = await call("move_observation", {
      observation_id: adminId,
      node: `GET ${HOST}/app/article`,
    });
    expect(answer.isError).toBe(true);
    expect(answer.data["reason"]).toBe("invalid");
    expect(String(answer.data["detail"])).toContain("Nothing was moved");
    expect(String(answer.data["detail"])).toContain(`\n- ${HOST}/api/admin`);
    expect(await placedOn(adminId)).toBe(`${HOST}/api`);
  });

  test("another session may not move it, nor it the other's; nothing moves", async () => {
    const theirs = await call(
      "move_observation",
      { observation_id: adminId, node: HOST },
      two,
    );
    expect(theirs.isError).toBe(true);
    expect(theirs.data["reason"]).toBe("unauthorized");
    expect(String(theirs.data["detail"])).toContain(
      "Only the session that recorded an observation may move it",
    );
    expect(await placedOn(adminId)).toBe(`${HOST}/api`);
    const mine = await call("move_observation", {
      observation_id: overviewId,
      node: `${HOST}/api/admin`,
    });
    expect(mine.data["reason"]).toBe("unauthorized");
    expect(await placedOn(overviewId)).toBe(`GET ${HOST}/api/admin/overview`);
  });

  test("an operator's merge takes the placement to the node that survives", async () => {
    const back = await call("move_observation", {
      observation_id: adminId,
      node: `${HOST}/api/admin`,
    });
    expect(back.isError ? back.text : "moved").toBe("moved");
    await withStore((store) =>
      store.mergeSurfaceNodes("target-1", { paths: [`${HOST}/api/admin`] }),
    );
    expect(await placedOn(adminId)).toBe(`${HOST}/api/{id}`);
    expect(await onNode(`${HOST}/api/{id}`)).toEqual([adminId]);
  });

  test("a session resumed under a new attempt still moves its own; the paused attempt cannot", async () => {
    await withStore((store) =>
      Effect.gen(function* () {
        yield* store.settleAttempt("attempt-1", "interrupted");
        yield* store.seedAttempt({
          ...RESUMED,
          ...SEED,
          question: "Question of intent-1.",
          continuesAttemptId: "attempt-1",
        });
      }),
    );
    const paused = await call("move_observation", {
      observation_id: adminId,
      node: `${HOST}/api`,
    });
    expect(paused.isError).toBe(true);
    expect(paused.data["reason"]).toBe("stale");
    const answer = await call(
      "move_observation",
      { observation_id: adminId, node: `${HOST}/api` },
      resumed,
    );
    expect(answer.isError ? answer.text : "moved").toBe("moved");
    expect(await placedOn(adminId)).toBe(`${HOST}/api`);
  });
});
