/**
 * Placement beyond REST (round ptree, measurement 2, step 2), over real HTTP against a real
 * SQLite file: `record_observation` and `move_observation` take, and refuse, the nodes of a
 * declared operation — a GraphQL field (host → the endpoint's transport → the type → the
 * field), a JSON-RPC method (→ one namespace per dotted prefix → the method), and a gRPC
 * method native and under a gateway's REST prefix (→ `grpc:/` → package parts → service →
 * method). A refusal lists the nodes it takes spelled exactly as the surface tree prints
 * them. The rest of the placement rules are `placement.test.ts`'s:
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

import { placementLine } from "@bit/contracts";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseWireArgs } from "../persistence/fixtures";
import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-placement-protocols-"));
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

const credentialFor = (
  binding: typeof BINDING | typeof OTHER,
  name: string,
) => {
  class Issued extends Context.Service<Issued, IssuedCredential>()(
    `test/PlacementProtocols${name}`,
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

const hub = Layer.fresh(AttemptEnds.layer);

const testLayer = Layer.unwrap(
  Effect.map(AttemptEnds, (ends) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(AttemptEnds, ends),
      }),
      ONE.layer,
      TWO.layer,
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

/** One entry of an observation's assets: a POST that carried a declared operation. */
const carried = (
  path: string,
  protocol: string,
  key: string,
  extra: Record<string, unknown> = {},
) => ({
  url: `${BASE}${path}`,
  method: "POST",
  relation: "tested",
  operation: { protocol, key },
  ...extra,
});

/** The nodes a refusal lists, one per `- ` line, in its order. */
const listed = (detail: unknown): readonly string[] =>
  String(detail)
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));

/** Every node path of the target's surface tree, as the tree prints it. */
const tree = () =>
  withStore((store) =>
    store
      .surfaceTree(BINDING.targetId)
      .pipe(Effect.map((nodes) => nodes.map((node) => node.path))),
  );

/** Records one observation, expecting it recorded, and answers its id and receipt line. */
const recorded = async (
  operationId: string,
  assets: readonly Record<string, unknown>[],
  node: string,
) => {
  const answer = await call(
    "record_observation",
    observation(operationId, assets, node),
  );
  expect(answer.isError ? answer.text : "recorded").toBe("recorded");
  return {
    id: String(answer.data["observation_id"]),
    placed: String(answer.data["placed"]),
  };
};

/** Moves one of the first worker's observations, expecting it moved; answers the receipt. */
const moved = async (observationId: string, node: string) => {
  const answer = await call("move_observation", {
    observation_id: observationId,
    node,
  });
  expect(answer.isError ? answer.text : "moved").toBe("moved");
  return String(answer.data["placed"]);
};

/** A record that must be refused for its node: what it lists, with nothing written. */
const refusedRecord = async (
  operationId: string,
  assets: readonly Record<string, unknown>[],
  node?: string,
) => {
  const before = await count();
  const answer = await call(
    "record_observation",
    observation(operationId, assets, node),
  );
  expect(answer.isError).toBe(true);
  expect(answer.data["reason"]).toBe("invalid");
  const detail = String(answer.data["detail"]);
  expect(detail).toContain(
    node === undefined ? "needs node" : `node '${node}' is not on the path`,
  );
  expect(await count()).toBe(before);
  return listed(detail);
};

/** A move that must be refused for its node: what it lists, with the placement unchanged. */
const refusedMove = async (observationId: string, node: string) => {
  const before = await placedOn(observationId);
  const answer = await call("move_observation", {
    observation_id: observationId,
    node,
  });
  expect(answer.isError).toBe(true);
  expect(answer.data["reason"]).toBe("invalid");
  const detail = String(answer.data["detail"]);
  expect(detail).toContain(`node '${node}' is not on the path`);
  expect(detail).toContain("Nothing was moved");
  expect(await placedOn(observationId)).toBe(before);
  return listed(detail);
};

const receipt = (
  path: string,
  covers: number,
  tested: number,
  observationId: string,
) => placementLine({ path, covers, tested, observationId });

const GQL = `POST ${HOST}/graphql`;
const RPC = `POST ${HOST}/rpc`;

/** The siblings every level has, recorded by the other worker on the host. */
beforeAll(async () => {
  const answer = await call(
    "record_observation",
    observation(
      "op-siblings",
      [
        carried("/graphql", "graphql", "Mutation.deleteNote"),
        carried("/graphql", "graphql", "Query.notes"),
        carried("/rpc", "jsonrpc", "billing.history"),
        carried("/rpc", "jsonrpc", "notes.list"),
        carried("/acme.Orders/List", "grpc", "/acme.Orders/List"),
        carried("/api/grpc/acme.Orders/List", "grpc", "/acme.Orders/List"),
      ],
      HOST,
    ),
    two,
  );
  expect(answer.isError ? answer.text : "recorded").toBe("recorded");
});

describe("a GraphQL field (ptree measurement 2)", () => {
  const REFUND = carried("/graphql", "graphql", "Mutation.refundOrder", {
    members: ["body: input.id"],
  });
  const NODES = [
    HOST,
    `${HOST}/graphql`,
    GQL,
    `${GQL} graphql:Mutation`,
    `${GQL} graphql:Mutation.refundOrder`,
    `${GQL} graphql:Mutation.refundOrder body: input.id`,
  ];
  let id = "";

  test("without a node it is refused with the host, the endpoint's transport, the type, the field and the member", async () => {
    expect(await refusedRecord("op-gql", [REFUND])).toEqual(NODES);
  });

  test("another type, a sibling field, another endpoint and an unnamed member are refused with the same list", async () => {
    for (const node of [
      `${GQL} graphql:Query`,
      `${GQL} graphql:Query.notes`,
      `${GQL} graphql:Mutation.deleteNote`,
      RPC,
      `${GQL} graphql:Mutation.refundOrder body: input.reason`,
    ])
      expect(await refusedRecord("op-gql", [REFUND], node)).toEqual(NODES);
  });

  test("the type is taken: it covers every Mutation field, and each listed node is spelled as the tree prints it", async () => {
    const answer = await recorded(
      "op-gql",
      [REFUND],
      `${GQL} graphql:Mutation`,
    );
    id = answer.id;
    expect(answer.placed).toBe(receipt(`${GQL} graphql:Mutation`, 2, 1, id));
    expect(await placedOn(id)).toBe(`${GQL} graphql:Mutation`);
    const printed = await tree();
    for (const node of NODES) expect(printed).toContain(node);
  });

  test("its node read returns it, and so does the ancestor read from a sibling field it never called", async () => {
    expect(await onNode(`${GQL} graphql:Mutation`)).toEqual([id]);
    expect(await above(`${GQL} graphql:Mutation.deleteNote`)).toContain(
      `${id} @ ${GQL} graphql:Mutation`,
    );
    expect(await above(`${GQL} graphql:Query.notes`)).not.toContain(
      `${id} @ ${GQL} graphql:Mutation`,
    );
  });

  test("it moves to the field, the member and the transport; Query and another endpoint are refused with its nodes", async () => {
    expect(await moved(id, `${GQL} graphql:Mutation.refundOrder`)).toBe(
      receipt(`${GQL} graphql:Mutation.refundOrder`, 1, 1, id),
    );
    expect(
      await moved(id, `${GQL} graphql:Mutation.refundOrder body: input.id`),
    ).toBe(
      receipt(`${GQL} graphql:Mutation.refundOrder body: input.id`, 1, 1, id),
    );
    expect(await moved(id, GQL)).toBe(receipt(GQL, 3, 1, id));
    for (const node of [`${GQL} graphql:Query`, RPC])
      expect(await refusedMove(id, node)).toEqual(NODES);
    expect(await moved(id, `${GQL} graphql:Mutation`)).toBe(
      receipt(`${GQL} graphql:Mutation`, 2, 1, id),
    );
  });
});

describe("a JSON-RPC method (ptree measurement 2)", () => {
  const REFUND = carried("/rpc", "jsonrpc", "billing.refund");
  const NODES = [
    HOST,
    `${HOST}/rpc`,
    RPC,
    `${RPC} jsonrpc:billing`,
    `${RPC} jsonrpc:billing.refund`,
  ];
  let id = "";

  test("without a node it is refused with the host, the transport, the dotted-prefix namespace and the method", async () => {
    expect(await refusedRecord("op-rpc", [REFUND])).toEqual(NODES);
  });

  test("another namespace, a sibling method and another endpoint are refused with the same list", async () => {
    for (const node of [
      `${RPC} jsonrpc:notes`,
      `${RPC} jsonrpc:notes.list`,
      `${RPC} jsonrpc:billing.history`,
      GQL,
    ])
      expect(await refusedRecord("op-rpc", [REFUND], node)).toEqual(NODES);
  });

  test("the namespace is taken and covers every billing method; each listed node is spelled as the tree prints it", async () => {
    const answer = await recorded("op-rpc", [REFUND], `${RPC} jsonrpc:billing`);
    id = answer.id;
    expect(answer.placed).toBe(receipt(`${RPC} jsonrpc:billing`, 2, 1, id));
    const printed = await tree();
    for (const node of NODES) expect(printed).toContain(node);
    expect(await above(`${RPC} jsonrpc:billing.history`)).toContain(
      `${id} @ ${RPC} jsonrpc:billing`,
    );
    expect(await above(`${RPC} jsonrpc:notes.list`)).not.toContain(
      `${id} @ ${RPC} jsonrpc:billing`,
    );
  });

  test("it moves to the method and back; the notes namespace is refused with its nodes", async () => {
    expect(await moved(id, `${RPC} jsonrpc:billing.refund`)).toBe(
      receipt(`${RPC} jsonrpc:billing.refund`, 1, 1, id),
    );
    expect(await refusedMove(id, `${RPC} jsonrpc:notes`)).toEqual(NODES);
    expect(await moved(id, `${RPC} jsonrpc:billing`)).toBe(
      receipt(`${RPC} jsonrpc:billing`, 2, 1, id),
    );
  });
});

describe("a gRPC method, native and under a REST prefix (ptree measurement 2)", () => {
  const NATIVE = carried("/acme.Orders/Get", "grpc", "/acme.Orders/Get");
  const NATIVE_NODES = [
    HOST,
    `${HOST} grpc:/`,
    `${HOST} grpc:/acme`,
    `${HOST} grpc:/acme.Orders`,
    `${HOST} grpc:/acme.Orders/Get`,
  ];
  const PREFIXED = carried(
    "/api/grpc/acme.Orders/Get",
    "grpc",
    "/acme.Orders/Get",
  );
  const PREFIXED_NODES = [
    HOST,
    `${HOST}/api`,
    `${HOST}/api/grpc`,
    `${HOST}/api/grpc grpc:/`,
    `${HOST}/api/grpc grpc:/acme`,
    `${HOST}/api/grpc grpc:/acme.Orders`,
    `${HOST}/api/grpc grpc:/acme.Orders/Get`,
  ];
  let native = "";
  let prefixed = "";

  test("without a node a native method lists its gRPC chain only, not the REST path its url looks like", async () => {
    expect(await refusedRecord("op-grpc", [NATIVE])).toEqual(NATIVE_NODES);
  });

  test("the REST nodes its url looks like, and a sibling method, are refused with that list", async () => {
    for (const node of [
      `${HOST}/acme.Orders`,
      `${HOST}/acme.Orders/Get`,
      `${HOST} grpc:/acme.Orders/List`,
      `${HOST}/api/grpc grpc:/acme.Orders`,
    ])
      expect(await refusedRecord("op-grpc", [NATIVE], node)).toEqual(
        NATIVE_NODES,
      );
  });

  test("the service is taken and covers both its methods; each listed node is spelled as the tree prints it", async () => {
    const answer = await recorded(
      "op-grpc",
      [NATIVE],
      `${HOST} grpc:/acme.Orders`,
    );
    native = answer.id;
    expect(answer.placed).toBe(
      receipt(`${HOST} grpc:/acme.Orders`, 2, 1, native),
    );
    const printed = await tree();
    for (const node of NATIVE_NODES) expect(printed).toContain(node);
    expect(printed).not.toContain(`${HOST}/acme.Orders`);
    expect(await above(`${HOST} grpc:/acme.Orders/List`)).toContain(
      `${native} @ ${HOST} grpc:/acme.Orders`,
    );
  });

  test("the native one moves to grpc:/ and the method; the prefixed service is refused with its nodes", async () => {
    expect(await moved(native, `${HOST} grpc:/`)).toBe(
      receipt(`${HOST} grpc:/`, 2, 1, native),
    );
    expect(await moved(native, `${HOST} grpc:/acme.Orders/Get`)).toBe(
      receipt(`${HOST} grpc:/acme.Orders/Get`, 1, 1, native),
    );
    expect(
      await refusedMove(native, `${HOST}/api/grpc grpc:/acme.Orders`),
    ).toEqual(NATIVE_NODES);
  });

  test("under a prefix it lists the prefix's REST namespaces, then its gRPC chain; the native service is refused", async () => {
    expect(await refusedRecord("op-grpc-prefix", [PREFIXED])).toEqual(
      PREFIXED_NODES,
    );
    for (const node of [
      `${HOST} grpc:/acme.Orders`,
      `${HOST}/api/grpc/acme.Orders`,
      `GET ${HOST}/api/grpc/acme.Orders/Get`,
    ])
      expect(await refusedRecord("op-grpc-prefix", [PREFIXED], node)).toEqual(
        PREFIXED_NODES,
      );
  });

  test("the prefixed service is taken; it moves up to /api, which covers what is under it", async () => {
    const answer = await recorded(
      "op-grpc-prefix",
      [PREFIXED],
      `${HOST}/api/grpc grpc:/acme.Orders`,
    );
    prefixed = answer.id;
    expect(answer.placed).toBe(
      receipt(`${HOST}/api/grpc grpc:/acme.Orders`, 2, 1, prefixed),
    );
    const printed = await tree();
    for (const node of PREFIXED_NODES) expect(printed).toContain(node);
    expect(printed).not.toContain(`${HOST}/api/grpc/acme.Orders`);
    expect(await moved(prefixed, `${HOST}/api`)).toBe(
      receipt(`${HOST}/api`, 2, 1, prefixed),
    );
    expect(await refusedMove(prefixed, `${HOST} grpc:/`)).toEqual(
      PREFIXED_NODES,
    );
  });

  test("its raw METHOD host/path names the method it hangs on, as in every read", async () => {
    const answer = await recorded(
      "op-grpc-raw",
      [PREFIXED],
      `POST ${HOST}/api/grpc/acme.Orders/Get`,
    );
    expect(answer.placed).toBe(
      receipt(`${HOST}/api/grpc grpc:/acme.Orders/Get`, 1, 1, answer.id),
    );
  });

  test("an endpoint first recorded as plain REST, then declared a gRPC method, lists only its gRPC chain", async () => {
    const plain = await call(
      "record_observation",
      observation(
        "op-plain-pay",
        [
          {
            url: `${BASE}/acme.Billing/Pay`,
            method: "POST",
            relation: "tested",
          },
        ],
        `POST ${HOST}/acme.Billing/Pay`,
      ),
      two,
    );
    expect(plain.isError ? plain.text : "recorded").toBe("recorded");
    const PAY = carried("/acme.Billing/Pay", "grpc", "/acme.Billing/Pay");
    const nodes = [
      HOST,
      `${HOST} grpc:/`,
      `${HOST} grpc:/acme`,
      `${HOST} grpc:/acme.Billing`,
      `${HOST} grpc:/acme.Billing/Pay`,
    ];
    expect(await refusedRecord("op-pay", [PAY])).toEqual(nodes);
    expect(
      await refusedRecord("op-pay", [PAY], `${HOST}/acme.Billing`),
    ).toEqual(nodes);
    const answer = await recorded(
      "op-pay",
      [PAY],
      `${HOST} grpc:/acme.Billing`,
    );
    expect(answer.placed).toBe(
      receipt(`${HOST} grpc:/acme.Billing`, 1, 1, answer.id),
    );
  });
});

describe("an MCP tool (ptree measurement 2, step 5)", () => {
  const MCP = `POST ${HOST}/mcp`;
  const READ = carried("/mcp", "mcp", "tools/call vault_read", {
    members: ["body: vault_pin"],
  });
  const NODES = [
    HOST,
    `${HOST}/mcp`,
    MCP,
    `${MCP} mcp:tools/call`,
    `${MCP} mcp:tools/call vault_read`,
    `${MCP} mcp:tools/call vault_read body: vault_pin`,
  ];
  let id = "";

  beforeAll(async () => {
    const answer = await call(
      "record_observation",
      observation(
        "op-mcp-siblings",
        [
          carried("/mcp", "mcp", "tools/call vault_list"),
          carried("/mcp", "mcp", "tools/call notes_search"),
          carried("/mcp", "mcp", "prompts/get summary"),
        ],
        HOST,
      ),
      two,
    );
    expect(answer.isError ? answer.text : "recorded").toBe("recorded");
  });

  test("without a node it is refused with the host, the transport, the MCP method, the tool and the member", async () => {
    expect(await refusedRecord("op-mcp", [READ])).toEqual(NODES);
  });

  test("a sibling tool, another MCP method and another endpoint are refused with the same list", async () => {
    for (const node of [
      `${MCP} mcp:tools/call vault_list`,
      `${MCP} mcp:tools/call notes_search`,
      `${MCP} mcp:prompts/get`,
      GQL,
    ])
      expect(await refusedRecord("op-mcp", [READ], node)).toEqual(NODES);
  });

  test("the MCP method is taken and covers every tool; each listed node is spelled as the tree prints it", async () => {
    const answer = await recorded("op-mcp", [READ], `${MCP} mcp:tools/call`);
    id = answer.id;
    expect(answer.placed).toBe(receipt(`${MCP} mcp:tools/call`, 3, 1, id));
    const printed = await tree();
    for (const node of NODES) expect(printed).toContain(node);
    expect(await above(`${MCP} mcp:tools/call vault_list`)).toContain(
      `${id} @ ${MCP} mcp:tools/call`,
    );
    expect(await above(`${MCP} mcp:prompts/get summary`)).not.toContain(
      `${id} @ ${MCP} mcp:tools/call`,
    );
  });

  test("it moves to the tool and its member; the prompts method is refused with its nodes", async () => {
    expect(await moved(id, `${MCP} mcp:tools/call vault_read`)).toBe(
      receipt(`${MCP} mcp:tools/call vault_read`, 1, 1, id),
    );
    expect(
      await moved(id, `${MCP} mcp:tools/call vault_read body: vault_pin`),
    ).toBe(
      receipt(`${MCP} mcp:tools/call vault_read body: vault_pin`, 1, 1, id),
    );
    expect(await refusedMove(id, `${MCP} mcp:prompts/get`)).toEqual(NODES);
    expect(await moved(id, MCP)).toBe(receipt(MCP, 4, 1, id));
  });
});
