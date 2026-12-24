/**
 * The surface tree (surface tree ST1), against a real SQLite file: the grammar of an
 * operation key and of a node path, the nodes `record_asset`, `record_observation` and the
 * importer write in their own transactions, the one inference of a template, path
 * resolution with its nearest paths, and the operator's merge and split.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  dimensionAddress,
  isIdSegment,
  isMemberRefusal,
  isOperationRefusal,
  memberKeyOf,
  operationIdentityOf,
  pathSegments,
  resourceUriTemplateOf,
  segmentKeyOf,
  surfaceNodePath,
  type SurfaceNodeStep,
  type SurfaceNodeView,
} from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  type AttemptCaller,
  type HostContext,
} from "./store";
import { nearestPaths, surfaceLinkKey } from "./surfaceStore";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-surface-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const TARGET = "target-1";
const HOST = "shop.test:8080";
const BASE = `http://${HOST}`;

const CALLER: AttemptCaller = {
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-1`,
  targetId: TARGET,
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_abc",
  workerId: "worker-1",
  attemptFence: 0,
};

const OPERATOR: HostContext = {
  callerScope: `${TARGET}/operator`,
  targetId: TARGET,
};

/** A store on a fresh file with one running attempt, and the file's own client. */
const withSeeded = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-1",
          goal: "Orders are private.",
          intentId: "intent-1",
          question: "Can one shopper read another's order?",
          attemptId: "attempt-1",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: null,
        });
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

/** The error of one tag an effect fails with; any other outcome is the test's defect. */
const failureOf =
  <Tag extends string>(tag: Tag) =>
  <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<Extract<E, { readonly _tag: Tag }>, never, R> =>
    Effect.matchEffect(effect, {
      onSuccess: () =>
        Effect.die(new Error(`expected a ${tag}, and the call succeeded`)),
      onFailure: (error) =>
        error._tag === tag
          ? Effect.succeed(error as Extract<E, { readonly _tag: Tag }>)
          : Effect.die(error),
    });
/** A store write's refusal. */
const refused = failureOf("MutationError");
/** A surface read's or correction's refusal. */
const surfaceRefused = failureOf("SurfaceRefused");

let operation = 0;
const nextOperation = () => {
  operation += 1;
  return `op-${String(operation)}`;
};

/** Records one endpoint, with the operation it carries when one is given. */
const endpoint = (
  store: Store,
  method: string,
  path: string,
  declared?: {
    readonly protocol: "rest" | "graphql" | "grpc" | "jsonrpc" | "mcp";
    readonly key: string;
  },
) =>
  store.recordAsset(CALLER, {
    operationId: nextOperation(),
    kind: "endpoint",
    url: `${BASE}${path}`,
    method,
    note: "found while testing",
    ...(declared === undefined ? {} : { operation: declared }),
  });

/** A tree as lines: `path [level] assets/observations`, in the route's order. */
const lines = (nodes: readonly SurfaceNodeView[]): readonly string[] =>
  nodes.map(
    (node) =>
      `${node.path} [${node.level}] ${String(node.assets)}/${String(node.observations)}`,
  );

const treeLines = (store: Store) =>
  Effect.map(store.surfaceTree(TARGET), lines);

const count = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(
    sql<{ n: number }>`SELECT COUNT(*) AS n FROM ${sql(table)}`,
    (rows) => rows[0]?.n ?? -1,
  );

describe("an operation key's grammar (operationIdentityOf)", () => {
  const steps = (
    protocol: Parameters<typeof operationIdentityOf>[0]["protocol"],
    key: string,
    path?: string,
  ) => {
    const identity = operationIdentityOf({ protocol, key }, path);
    return isOperationRefusal(identity)
      ? identity.detail
      : [
          identity.key,
          ...identity.steps.map((step) => `${step.level} ${step.key}`),
        ];
  };

  test("each protocol's key reduces to its canonical form and the nodes it is", () => {
    expect(steps("graphql", " Mutation.refundOrder ")).toEqual([
      "Mutation.refundOrder",
      "namespace graphql:Mutation",
      "operation refundOrder",
    ]);
    // gRPC-web and Connect take the same key; the leading slash is canonical.
    expect(steps("grpc", "acme.orders.v1.OrderService/GetOrder")).toEqual([
      "/acme.orders.v1.OrderService/GetOrder",
      "transport grpc:/",
      "namespace acme",
      "namespace orders",
      "namespace v1",
      "namespace OrderService",
      "operation /GetOrder",
    ]);
    expect(steps("jsonrpc", "admin.users.delete")).toEqual([
      "admin.users.delete",
      "namespace jsonrpc:admin",
      "namespace users",
      "operation delete",
    ]);
    expect(steps("jsonrpc", "eth_getBalance")).toEqual([
      "eth_getBalance",
      "operation jsonrpc:eth_getBalance",
    ]);
    expect(steps("mcp", "tools/call   search_orders")).toEqual([
      "tools/call search_orders",
      "namespace mcp:tools/call",
      "operation search_orders",
    ]);
    expect(steps("mcp", "resources/read file:///{path}")).toEqual([
      "resources/read file:///{path}",
      "namespace mcp:resources/read",
      "operation file:///{path}",
    ]);
    // `rest` adds no node: the endpoint's own method and path are its operation.
    expect(steps("rest", "get /orders/{id}")).toEqual(["GET /orders/{id}"]);
  });

  test("an MCP resource is keyed by its template: the one resource a worker read becomes {id}, by the tree's own id inference", () => {
    // What both weak models sent (ST1 review 1, M1), and what they should have.
    for (const sent of ["order://201", "order://202", "order://{id}"]) {
      expect(steps("mcp", `resources/read ${sent}`)).toEqual([
        "resources/read order://{id}",
        "namespace mcp:resources/read",
        "operation order://{id}",
      ]);
    }
    const template = (uri: string) => resourceUriTemplateOf(uri);
    // Every id-like part, by `isIdSegment`: a number, a UUID, long hex.
    expect(template("shop://orders/17/lines/3")).toBe(
      "shop://orders/{id}/lines/{id}",
    );
    expect(
      template("file:///exports/0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e/report"),
    ).toBe("file:///exports/{id}/report");
    expect(template("blob:0123456789abcdef")).toBe("blob:{id}");
    // A query or a fragment is not a part of the path, and stays as sent.
    expect(template("order://201?expand=lines#17")).toBe(
      "order://{id}?expand=lines#17",
    );
    // Nothing id-like, a template with another name, and no scheme at all: as sent.
    expect(template("config://app/v2")).toBe("config://app/v2");
    expect(template("order://{order_id}")).toBe("order://{order_id}");
    expect(template("orders/latest")).toBe("orders/latest");
    // A tool or a prompt is named, never templated: `42` is a tool's name.
    expect(steps("mcp", "tools/call 42")).toEqual([
      "tools/call 42",
      "namespace mcp:tools/call",
      "operation 42",
    ]);
    expect(steps("mcp", "prompts/get 2024")).toEqual([
      "prompts/get 2024",
      "namespace mcp:prompts/get",
      "operation 2024",
    ]);
  });

  test("a GraphQL root type is taken in any case and kept as Query, Mutation or Subscription; any other type is kept as sent", () => {
    for (const sent of ["query.orders", "QUERY.orders", "Query.orders"]) {
      expect(steps("graphql", sent)).toEqual([
        "Query.orders",
        "namespace graphql:Query",
        "operation orders",
      ]);
    }
    expect(steps("graphql", "mutation.refundOrder")).toEqual([
      "Mutation.refundOrder",
      "namespace graphql:Mutation",
      "operation refundOrder",
    ]);
    expect(steps("graphql", "subscription.orderChanged")).toEqual([
      "Subscription.orderChanged",
      "namespace graphql:Subscription",
      "operation orderChanged",
    ]);
    // Not a root type: a schema's own names are case-sensitive, and the field always is.
    expect(steps("graphql", "order.Total")).toEqual([
      "order.Total",
      "namespace graphql:order",
      "operation Total",
    ]);
    expect(steps("graphql", "RootQuery.orders")).toEqual([
      "RootQuery.orders",
      "namespace graphql:RootQuery",
      "operation orders",
    ]);
  });

  test("a key that does not read is refused with a sentence that shows a valid one", () => {
    expect(steps("graphql", "RefundOrder")).toContain(
      "like Query.orders or Mutation.refundOrder",
    );
    expect(steps("graphql", "Mutation.refund.order")).toContain(
      "is not a GraphQL schema coordinate",
    );
    expect(steps("grpc", "GetOrder")).toContain(
      "a grpc key is /package.Service/Method",
    );
    expect(steps("jsonrpc", "orders..refund")).toContain(
      "no empty part between dots",
    );
    expect(steps("jsonrpc", "orders refund")).toContain(
      "is not a JSON-RPC method",
    );
    expect(steps("mcp", "tools/list")).toContain(
      "tools/call <tool name>, resources/read <uri template> or prompts/get <prompt name>",
    );
    // The refusal shows the wrong key beside the right one (ST1 review 1, M1).
    expect(steps("mcp", "resources/read")).toContain(
      "resources/read order://{id} is right, resources/read order://201 is wrong",
    );
    // A JSON-RPC key is the bare method name: not the body, and not a call.
    for (const sent of [
      '{"method":"orders.refund"}',
      "orders.refund(1)",
      "orders.refund()",
      "orders[0]",
    ]) {
      expect(steps("jsonrpc", sent)).toContain(
        "is not a JSON-RPC method name; a jsonrpc key is the bare method name from the request body, like orders.refund",
      );
    }
    // Names that are names: a slash, a dollar sign, an underscore, a colon.
    for (const sent of [
      "textDocument/didOpen",
      "$/cancelRequest",
      "eth_getBalance",
      "ns:method",
    ]) {
      expect(steps("jsonrpc", sent)).toBeArray();
    }
    expect(steps("rest", "/orders")).toContain(
      "leave operation out for a plain HTTP endpoint",
    );
    expect(steps("graphql", "   ")).toContain("an operation needs a key");
    expect(steps("jsonrpc", "a".repeat(301))).toContain(
      "at most 300 characters",
    );
  });

  test("a grpc key must be the path the request went to", () => {
    expect(
      steps("grpc", "/acme.v1.Orders/Get", "/grpc-web/acme.v1.Orders/Get"),
    ).toEqual([
      "/acme.v1.Orders/Get",
      "transport grpc:/",
      "namespace acme",
      "namespace v1",
      "namespace Orders",
      "operation /Get",
    ]);
    expect(steps("grpc", "/acme.v1.Orders/Get", "/graphql")).toContain(
      "is not the path of this URL (/graphql)",
    );
  });

  test("a grpc key's prefix is what the path holds before it: none for native gRPC, the gateway's path otherwise; a key sent with the prefix in it is refused with the key it should have been (surface tree ST3a)", () => {
    const prefixOf = (key: string, path?: string) => {
      const identity = operationIdentityOf({ protocol: "grpc", key }, path);
      return isOperationRefusal(identity) ? identity.detail : identity.prefix;
    };
    expect(prefixOf("/acme.v1.Orders/Get", "/acme.v1.Orders/Get")).toBe("");
    expect(prefixOf("acme.v1.Orders/Get", "/api/grpc/acme.v1.Orders/Get")).toBe(
      "/api/grpc",
    );
    expect(prefixOf("/acme.v1.Orders/Get", "/t/17/acme.v1.Orders/Get")).toBe(
      "/t/17",
    );
    // No path to read it from: none.
    expect(prefixOf("/acme.v1.Orders/Get")).toBe("");
    // The steps are the same wherever the method is served.
    expect(
      steps("grpc", "/acme.v1.Orders/Get", "/api/grpc/acme.v1.Orders/Get"),
    ).toEqual(steps("grpc", "/acme.v1.Orders/Get", "/acme.v1.Orders/Get"));
    // Every other protocol hangs below its endpoint: no prefix.
    for (const [protocol, key] of [
      ["graphql", "Query.orders"],
      ["jsonrpc", "orders.refund"],
      ["mcp", "tools/call search_orders"],
      ["rest", "GET /orders"],
    ] as const) {
      const identity = operationIdentityOf({ protocol, key }, "/api/x");
      expect(isOperationRefusal(identity) ? "refused" : identity.prefix).toBe(
        "",
      );
    }
    expect(prefixOf("/api/grpc/acme.v1.Orders/Get")).toBe(
      "'/api/grpc/acme.v1.Orders/Get' is more than a gRPC method path; a grpc key is /package.Service/Method alone, here /acme.v1.Orders/Get — leave /api/grpc out of the key: bit reads the path a gateway serves the method under from the url",
    );
  });
});

describe("a node's path (surfaceNodePath)", () => {
  const host: SurfaceNodeStep = { level: "host", protocol: null, key: HOST };
  const rest = (key: string): SurfaceNodeStep => ({
    level: "namespace",
    protocol: "rest",
    key,
  });
  const method = (
    key: string,
    level: "operation" | "transport" = "operation",
  ): SurfaceNodeStep => ({ level, protocol: "rest", key });

  test("the grammar, protocol by protocol", () => {
    expect(surfaceNodePath([host])).toBe("shop.test:8080");
    expect(surfaceNodePath([host, rest("/")])).toBe("shop.test:8080/");
    expect(
      surfaceNodePath([host, rest("/api"), rest("/orders"), rest("/{id}")]),
    ).toBe("shop.test:8080/api/orders/{id}");
    expect(
      surfaceNodePath([
        host,
        rest("/api"),
        rest("/orders"),
        rest("/{id}"),
        method("GET"),
      ]),
    ).toBe("GET shop.test:8080/api/orders/{id}");
    const transport = [host, rest("/graphql"), method("POST", "transport")];
    expect(surfaceNodePath(transport)).toBe("POST shop.test:8080/graphql");
    expect(
      surfaceNodePath([
        ...transport,
        { level: "namespace", protocol: "graphql", key: "graphql:Mutation" },
      ]),
    ).toBe("POST shop.test:8080/graphql graphql:Mutation");
    expect(
      surfaceNodePath([
        ...transport,
        { level: "namespace", protocol: "graphql", key: "graphql:Mutation" },
        { level: "operation", protocol: "graphql", key: "refundOrder" },
      ]),
    ).toBe("POST shop.test:8080/graphql graphql:Mutation.refundOrder");
    expect(
      surfaceNodePath([
        host,
        rest("/rpc"),
        method("POST", "transport"),
        { level: "namespace", protocol: "jsonrpc", key: "jsonrpc:admin" },
        { level: "namespace", protocol: "jsonrpc", key: "users" },
        { level: "operation", protocol: "jsonrpc", key: "delete" },
      ]),
    ).toBe("POST shop.test:8080/rpc jsonrpc:admin.users.delete");
    expect(
      surfaceNodePath([
        host,
        rest("/mcp"),
        method("POST", "transport"),
        { level: "namespace", protocol: "mcp", key: "mcp:tools/call" },
        { level: "operation", protocol: "mcp", key: "search_orders" },
      ]),
    ).toBe("POST shop.test:8080/mcp mcp:tools/call search_orders");
    const grpc: SurfaceNodeStep[] = [
      host,
      { level: "transport", protocol: "grpc", key: "grpc:/" },
      { level: "namespace", protocol: "grpc", key: "acme" },
      { level: "namespace", protocol: "grpc", key: "v1" },
      { level: "namespace", protocol: "grpc", key: "Orders" },
      { level: "operation", protocol: "grpc", key: "/Get" },
    ];
    expect(surfaceNodePath(grpc.slice(0, 2))).toBe("shop.test:8080 grpc:/");
    expect(surfaceNodePath(grpc.slice(0, 4))).toBe(
      "shop.test:8080 grpc:/acme.v1",
    );
    expect(surfaceNodePath(grpc)).toBe(
      "shop.test:8080 grpc:/acme.v1.Orders/Get",
    );
  });

  test("a declared operation's path is always what carries it, then protocol:key", () => {
    for (const [protocol, key] of [
      ["graphql", "Query.orders"],
      ["jsonrpc", "admin.users.delete"],
      ["jsonrpc", "ping"],
      ["mcp", "prompts/get summary"],
    ] as const) {
      const identity = operationIdentityOf({ protocol, key });
      if (isOperationRefusal(identity)) throw new Error(identity.detail);
      expect(
        surfaceNodePath([
          host,
          rest("/x"),
          method("POST", "transport"),
          ...identity.steps.map((step) => ({ ...step, protocol })),
        ]),
      ).toBe(`POST shop.test:8080/x ${protocol}:${identity.key}`);
    }
    const grpc = operationIdentityOf({
      protocol: "grpc",
      key: "/acme.v1.Orders/Get",
    });
    if (isOperationRefusal(grpc)) throw new Error(grpc.detail);
    expect(
      surfaceNodePath([
        host,
        ...grpc.steps.map((step) => ({ ...step, protocol: "grpc" as const })),
      ]),
    ).toBe("shop.test:8080 grpc:/acme.v1.Orders/Get");
  });
});

describe("the one inference: id-like path segments", () => {
  test("numbers, UUIDs and long hex are ids; words, versions and short hex are not", () => {
    expect(isIdSegment("42")).toBe(true);
    expect(isIdSegment("0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e")).toBe(true);
    expect(isIdSegment("5f2b9c0e1d3a4f6b")).toBe(true);
    expect(isIdSegment("v1")).toBe(false);
    // A ULID, in either case (round graphids); not one letter it has none of, one that
    // starts past 7, or one a character short — and never a prefixed id.
    expect(isIdSegment("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(true);
    expect(isIdSegment("01arz3ndektsv4rrffq69g5fav")).toBe(true);
    expect(isIdSegment("01ARZ3NDEKTSV4RRFFQ69G5FAU")).toBe(false);
    expect(isIdSegment("81ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(false);
    expect(isIdSegment("01ARZ3NDEKTSV4RRFFQ69G5FA")).toBe(false);
    expect(isIdSegment("ex_2625c5ee236e")).toBe(false);
    expect(isIdSegment("orders")).toBe(false);
    expect(isIdSegment("beef")).toBe(false);
    expect(
      pathSegments("/api/v1/orders/42/items/5f2b9c0e1d3a4f6b").map(
        (segment) => segmentKeyOf(segment).key,
      ),
    ).toEqual(["/api", "/v1", "/orders", "/{id}", "/items", "/{id}"]);
    // `/` is one empty segment, and a trailing slash is one more.
    expect(pathSegments("/")).toEqual([""]);
    expect(pathSegments("/a/")).toEqual(["a", ""]);
  });
});

describe("nodes from recorded assets", () => {
  test("REST: path segments are namespaces, a numeric and a UUID id share one inferred template, each asset hangs on its method node, and a trailing slash is its own node", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/api/orders/17");
        yield* endpoint(
          store,
          "get",
          "/api/orders/0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e?expand=items",
        );
        yield* endpoint(store, "DELETE", "/api/orders/17");
        yield* endpoint(store, "GET", "/api/orders");
        yield* endpoint(store, "GET", "/api/orders/");
        yield* endpoint(store, "GET", "/");
        yield* endpoint(store, "GET", "/api/orders/17/items/5f2b9c0e1d3a4f6b");
        // The host itself, recorded as a host asset.
        yield* store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "host",
          url: BASE,
          method: null,
          note: "the shop's API host",
        });
        const tree = yield* store.surfaceTree(TARGET);
        return {
          tree,
          assets: yield* count(sql, "assets"),
          placed: yield* count(sql, "surface_node_assets"),
        };
      }),
    );
    expect(lines(read.tree)).toEqual([
      "shop.test:8080 [host] 1/0",
      "shop.test:8080/ [namespace] 0/0",
      "GET shop.test:8080/ [operation] 1/0",
      "shop.test:8080/api [namespace] 0/0",
      "shop.test:8080/api/orders [namespace] 0/0",
      "GET shop.test:8080/api/orders [operation] 1/0",
      "shop.test:8080/api/orders/ [namespace] 0/0",
      "GET shop.test:8080/api/orders/ [operation] 1/0",
      "shop.test:8080/api/orders/{id} [namespace] 0/0",
      "DELETE shop.test:8080/api/orders/{id} [operation] 1/0",
      "GET shop.test:8080/api/orders/{id} [operation] 2/0",
      "shop.test:8080/api/orders/{id}/items [namespace] 0/0",
      "shop.test:8080/api/orders/{id}/items/{id} [namespace] 0/0",
      "GET shop.test:8080/api/orders/{id}/items/{id} [operation] 1/0",
    ]);
    // Every asset hangs on exactly one node.
    expect(read.placed).toBe(read.assets);
    const template = read.tree.find(
      (node) => node.path === "shop.test:8080/api/orders/{id}",
    );
    expect(template).toMatchObject({
      level: "namespace",
      protocol: "rest",
      key: "/{id}",
      template: true,
      inferredTemplate: true,
      depth: 3,
      assetsBelow: 4,
      // The raw segments under it: what a split names.
      members: [
        { segment: "0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e", assets: 1 },
        { segment: "17", assets: 3 },
      ],
    });
    const host = read.tree[0];
    expect(host).toMatchObject({
      parentId: null,
      protocol: null,
      depth: 0,
      template: false,
      assetsBelow: 8,
    });
    expect(
      read.tree.find((node) => node.path === "shop.test:8080/api")?.members,
    ).toEqual([]);
  });

  test("GraphQL, JSON-RPC and MCP: the endpoint becomes a transport and each declared operation a node below it; one endpoint can carry two protocols", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // First seen as a plain endpoint: an operation like any other.
        yield* endpoint(store, "POST", "/graphql");
        const before = yield* treeLines(store);
        yield* endpoint(store, "POST", "/graphql", {
          protocol: "graphql",
          key: "Mutation.refundOrder",
        });
        yield* endpoint(store, "POST", "/graphql", {
          protocol: "graphql",
          key: "Query.orders",
        });
        // Declared again: nothing new.
        yield* endpoint(store, "POST", "/graphql", {
          protocol: "graphql",
          key: "Query.orders",
        });
        yield* endpoint(store, "POST", "/rpc", {
          protocol: "jsonrpc",
          key: "orders.refund",
        });
        // A method that is also a prefix of another: one node, an operation with a child.
        yield* endpoint(store, "POST", "/rpc", {
          protocol: "jsonrpc",
          key: "orders",
        });
        yield* endpoint(store, "POST", "/rpc", {
          protocol: "mcp",
          key: "tools/call search_orders",
        });
        // `rest` names nothing the URL does not: no node is added.
        yield* endpoint(store, "GET", "/health", {
          protocol: "rest",
          key: "GET /health",
        });
        return {
          before,
          after: yield* treeLines(store),
          assets: yield* count(sql, "assets"),
        };
      }),
    );
    expect(read.before).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/graphql [namespace] 0/0",
      "POST shop.test:8080/graphql [operation] 1/0",
    ]);
    expect(read.after).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/graphql [namespace] 0/0",
      "POST shop.test:8080/graphql [transport] 1/0",
      "POST shop.test:8080/graphql graphql:Mutation [namespace] 0/0",
      "POST shop.test:8080/graphql graphql:Mutation.refundOrder [operation] 0/0",
      "POST shop.test:8080/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/graphql graphql:Query.orders [operation] 0/0",
      "shop.test:8080/health [namespace] 0/0",
      "GET shop.test:8080/health [operation] 1/0",
      "shop.test:8080/rpc [namespace] 0/0",
      "POST shop.test:8080/rpc [transport] 1/0",
      "POST shop.test:8080/rpc jsonrpc:orders [operation] 0/0",
      "POST shop.test:8080/rpc jsonrpc:orders.refund [operation] 0/0",
      "POST shop.test:8080/rpc mcp:tools/call [namespace] 0/0",
      "POST shop.test:8080/rpc mcp:tools/call search_orders [operation] 0/0",
    ]);
    // Raw assets stay the leaves: three endpoints, however many operations.
    expect(read.assets).toBe(3);
  });

  test("MCP resources: two resources read, each keyed by its own URI, land on one templated node — from record_asset and from an observation's links alike", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/mcp", {
          protocol: "mcp",
          key: "resources/read order://201",
        });
        yield* endpoint(store, "POST", "/mcp", {
          protocol: "mcp",
          key: "resources/read order://202",
        });
        yield* endpoint(store, "POST", "/mcp", {
          protocol: "mcp",
          key: "tools/call search_orders",
        });
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [
              {
                url: `${BASE}/mcp`,
                method: "POST",
                relation: "tested",
                operation: {
                  protocol: "mcp",
                  key: "resources/read order://203",
                },
              },
              {
                url: `${BASE}/mcp`,
                method: "POST",
                relation: "tested",
                operation: {
                  protocol: "mcp",
                  key: "resources/read order://{id}",
                },
              },
            ],
          }),
        );
        return {
          observed: observed.observationId,
          tree: yield* treeLines(store),
          rows: yield* count(sql, "observation_nodes"),
        };
      }),
    );
    expect(read.tree).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/mcp [namespace] 0/0",
      "POST shop.test:8080/mcp [transport] 1/0",
      "POST shop.test:8080/mcp mcp:resources/read [namespace] 0/0",
      // Orders 201, 202 and 203 and the template itself: one node, one observation.
      "POST shop.test:8080/mcp mcp:resources/read order://{id} [operation] 0/1",
      "POST shop.test:8080/mcp mcp:tools/call [namespace] 0/0",
      "POST shop.test:8080/mcp mcp:tools/call search_orders [operation] 0/0",
    ]);
    // The two entries named one operation, so the link is recorded on it once.
    expect(read.rows).toBe(1);
  });

  test("gRPC: the asset hangs on its method under the host's grpc:/ transport, a gateway at a path prefix is the same method under that prefix, and an asset first recorded plain is re-hung with its observation and its old REST nodes are gone", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const plain = yield* endpoint(store, "POST", "/acme.v1.Orders/Get");
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [
              {
                url: `${BASE}/acme.v1.Orders/Get`,
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        const before = yield* treeLines(store);
        const declared = yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
        });
        yield* endpoint(store, "POST", "/grpc-web/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "acme.v1.Orders/Get",
        });
        yield* endpoint(store, "POST", "/acme.v1.Orders/Cancel", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Cancel",
        });
        // Linked later with nothing declared: still its gRPC method.
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [
              {
                url: `${BASE}/acme.v1.Orders/Get`,
                method: "POST",
                relation: "used",
              },
            ],
          }),
        );
        const mismatch = yield* refused(
          endpoint(store, "POST", "/graphql", {
            protocol: "grpc",
            key: "/acme.v1.Orders/Get",
          }),
        );
        return {
          same: plain.assetId === declared.assetId,
          observed: observed.observationId,
          before,
          after: yield* treeLines(store),
          rows: yield* sql<{
            observation_id: string;
            relation: string;
            path: string;
          }>`SELECT n.observation_id, n.relation, s.key AS path
               FROM observation_nodes n JOIN surface_nodes s ON s.id = n.node_id
              ORDER BY n.observation_id`,
          mismatch,
          assets: yield* count(sql, "assets"),
        };
      }),
    );
    expect(read.same).toBe(true);
    expect(read.before).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/acme.v1.Orders [namespace] 0/0",
      "shop.test:8080/acme.v1.Orders/Get [namespace] 0/0",
      "POST shop.test:8080/acme.v1.Orders/Get [operation] 1/1",
    ]);
    expect(read.after).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080 grpc:/ [transport] 0/0",
      "shop.test:8080 grpc:/acme [namespace] 0/0",
      "shop.test:8080 grpc:/acme.v1 [namespace] 0/0",
      "shop.test:8080 grpc:/acme.v1.Orders [namespace] 0/0",
      "shop.test:8080 grpc:/acme.v1.Orders/Cancel [operation] 1/0",
      // The asset first recorded plain, and both observations.
      "shop.test:8080 grpc:/acme.v1.Orders/Get [operation] 1/2",
      // The gRPC-web gateway serves the same method under /grpc-web: its own transport,
      // under that path's namespace (surface tree ST3a).
      "shop.test:8080/grpc-web [namespace] 0/0",
      "shop.test:8080/grpc-web grpc:/ [transport] 0/0",
      "shop.test:8080/grpc-web grpc:/acme [namespace] 0/0",
      "shop.test:8080/grpc-web grpc:/acme.v1 [namespace] 0/0",
      "shop.test:8080/grpc-web grpc:/acme.v1.Orders [namespace] 0/0",
      "shop.test:8080/grpc-web grpc:/acme.v1.Orders/Get [operation] 1/0",
    ]);
    expect(read.rows.map((row) => [row.relation, row.path])).toEqual([
      ["tested", "/Get"],
      ["used", "/Get"],
    ]);
    expect(read.mismatch.reason).toBe("invalid");
    expect(read.mismatch.detail).toContain(
      "operation: the grpc key /acme.v1.Orders/Get is not the path of this URL (/graphql)",
    );
    // The refused call recorded nothing, not even the asset.
    expect(read.assets).toBe(3);
  });

  test("gRPC behind a path prefix hangs under that prefix's REST namespace: two gateways at two prefixes are two subtrees, the prefix's nodes are the ones a plain endpoint there hangs below, an id-like prefix segment is the parent's template, and what is recorded on /api is above the method (surface tree ST3a)", async () => {
    const GET = { protocol: "grpc", key: "/acme.Orders/Get" } as const;
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // A plain endpoint first: /api is made by it, and the gateway below reuses it.
        yield* endpoint(store, "GET", "/api/orders");
        const api = yield* endpoint(
          store,
          "POST",
          "/api/grpc/acme.Orders/Get",
          GET,
        );
        const admin = yield* endpoint(
          store,
          "POST",
          "/admin/grpc/acme.Orders/Get",
          GET,
        );
        // Recorded plain first, then declared: re-hung under its prefix, and the REST
        // nodes it leaves are deleted up to the prefix, which the transport now hangs on.
        const plain = yield* endpoint(
          store,
          "POST",
          "/api/grpc/acme.Orders/List",
        );
        const before = yield* treeLines(store);
        const declared = yield* endpoint(
          store,
          "POST",
          "/api/grpc/acme.Orders/List",
          { protocol: "grpc", key: "acme.Orders/List" },
        );
        // An id-like segment in the prefix: the template, as for any path.
        yield* endpoint(store, "POST", "/tenants/17/rpc/acme.Orders/Get", GET);
        yield* endpoint(store, "POST", "/tenants/18/rpc/acme.Orders/Get", GET);
        // What holds for /api: an observation on the host's /api endpoint itself.
        const onApi = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [
              { url: `${BASE}/api`, method: "GET", relation: "tested" },
              {
                url: `${BASE}/api/grpc/acme.Orders/Get`,
                method: "POST",
                relation: "tested",
                operation: GET,
              },
            ],
          }),
        );
        const above = yield* store.nodeObservations({
          goalId: "goal-1",
          path: `${HOST}/api/grpc grpc:/acme.Orders/Get`,
          ancestors: true,
        });
        const own = yield* store.nodeObservations({
          goalId: "goal-1",
          path: `${HOST}/api/grpc grpc:/acme.Orders/Get`,
          ancestors: false,
        });
        // The asset's raw path names the method it hangs on.
        const raw = yield* store.resolveSurfacePath(
          TARGET,
          `POST ${HOST}/admin/grpc/acme.Orders/Get`,
        );
        return {
          nodes: [api.node, admin.node, declared.node],
          same: plain.assetId === declared.assetId,
          before,
          after: yield* treeLines(store),
          above: above.read.map((each) => each.path),
          onApi: onApi.observationId,
          own: own.rows.map((row) => row.observationId),
          raw: raw.path,
          links: yield* store.surfaceLinksForGoal("goal-1"),
          apiAsset: api.assetId,
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
        };
      }),
    );
    expect(read.nodes).toEqual([
      "shop.test:8080/api/grpc grpc:/acme.Orders/Get",
      "shop.test:8080/admin/grpc grpc:/acme.Orders/Get",
      "shop.test:8080/api/grpc grpc:/acme.Orders/List",
    ]);
    expect(read.same).toBe(true);
    // Before the declaration: a plain endpoint, its path's segments as namespaces.
    expect(read.before).toContain(
      "POST shop.test:8080/api/grpc/acme.Orders/List [operation] 1/0",
    );
    expect(read.after).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/admin [namespace] 0/0",
      "shop.test:8080/admin/grpc [namespace] 0/0",
      "shop.test:8080/admin/grpc grpc:/ [transport] 0/0",
      "shop.test:8080/admin/grpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/admin/grpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:8080/admin/grpc grpc:/acme.Orders/Get [operation] 1/0",
      "shop.test:8080/api [namespace] 0/0",
      "GET shop.test:8080/api [operation] 1/1",
      "shop.test:8080/api/grpc [namespace] 0/0",
      "shop.test:8080/api/grpc grpc:/ [transport] 0/0",
      "shop.test:8080/api/grpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/api/grpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:8080/api/grpc grpc:/acme.Orders/Get [operation] 1/1",
      // Re-hung: no /api/grpc/acme.Orders namespace is left.
      "shop.test:8080/api/grpc grpc:/acme.Orders/List [operation] 1/0",
      "shop.test:8080/api/orders [namespace] 0/0",
      "GET shop.test:8080/api/orders [operation] 1/0",
      "shop.test:8080/tenants [namespace] 0/0",
      "shop.test:8080/tenants/{id} [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/ [transport] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/acme.Orders [namespace] 0/0",
      // Tenants 17 and 18: one method node, two assets.
      "shop.test:8080/tenants/{id}/rpc grpc:/acme.Orders/Get [operation] 2/0",
    ]);
    // The method's ancestors run through the prefix: /api is one of them.
    expect(read.above).toEqual([
      "shop.test:8080/api/grpc grpc:/acme.Orders",
      "shop.test:8080/api/grpc grpc:/acme",
      "shop.test:8080/api/grpc grpc:/",
      "shop.test:8080/api/grpc",
      "shop.test:8080/api",
      "shop.test:8080",
    ]);
    expect(read.own).toEqual([read.onApi]);
    expect(read.raw).toBe("shop.test:8080/admin/grpc grpc:/acme.Orders/Get");
    // The briefing's label: no HTTP method, the prefix, then the gRPC method.
    expect(read.links.assets.get(read.apiAsset)).toMatchObject({
      method: null,
      location: "/api/grpc grpc:/acme.Orders/Get",
    });
    expect(read.orphans).toEqual([]);
  });

  test("a gRPC method under a template goes with a split and a merge of its prefix's segment, like any endpoint there: its segment is the template's member, and a later declaration leaves it where the operator put it", async () => {
    const GET = { protocol: "grpc", key: "/acme.Orders/Get" } as const;
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/tenants/17/rpc/acme.Orders/Get", GET);
        yield* endpoint(store, "POST", "/tenants/18/rpc/acme.Orders/Get", GET);
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [
              {
                url: `${BASE}/tenants/18/rpc/acme.Orders/Get`,
                method: "POST",
                relation: "tested",
                operation: GET,
              },
            ],
          }),
        );
        const members = (yield* store.surfaceTree(TARGET)).find(
          (node) => node.path === `${HOST}/tenants/{id}`,
        )?.members;
        const split = yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/tenants/{id}`,
          segments: ["18"],
        });
        const afterSplit = yield* treeLines(store);
        // Declared again: it stays under the literal the operator made.
        const again = yield* endpoint(
          store,
          "POST",
          "/tenants/18/rpc/acme.Orders/Get",
          GET,
        );
        const merged = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/tenants/18`, `${HOST}/tenants/{id}`],
          name: "tenant",
        });
        const byId = new Map(
          (yield* store.surfaceTree(TARGET)).map((node) => [
            node.nodeId,
            node.path,
          ]),
        );
        const rows = yield* sql<{
          observation_id: string;
          node_id: string;
        }>`SELECT observation_id, node_id FROM observation_nodes`;
        return {
          members,
          split,
          afterSplit,
          again: again.node,
          merged,
          afterMerge: yield* treeLines(store),
          rows: rows.map((row) => [row.observation_id, byId.get(row.node_id)]),
          observed: observed.observationId,
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
        };
      }),
    );
    expect(read.members).toEqual([
      { segment: "17", assets: 1 },
      { segment: "18", assets: 1 },
    ]);
    expect(read.split).toEqual(["shop.test:8080/tenants/18"]);
    expect(read.afterSplit).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/tenants [namespace] 0/0",
      "shop.test:8080/tenants/18 [namespace] 0/0",
      "shop.test:8080/tenants/18/rpc [namespace] 0/0",
      "shop.test:8080/tenants/18/rpc grpc:/ [transport] 0/0",
      "shop.test:8080/tenants/18/rpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/tenants/18/rpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:8080/tenants/18/rpc grpc:/acme.Orders/Get [operation] 1/1",
      "shop.test:8080/tenants/{id} [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/ [transport] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:8080/tenants/{id}/rpc grpc:/acme.Orders/Get [operation] 1/0",
    ]);
    expect(read.again).toBe(
      "shop.test:8080/tenants/18/rpc grpc:/acme.Orders/Get",
    );
    expect(read.merged).toBe("shop.test:8080/tenants/{tenant}");
    expect(read.afterMerge).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/tenants [namespace] 0/0",
      "shop.test:8080/tenants/{tenant} [namespace] 0/0",
      "shop.test:8080/tenants/{tenant}/rpc [namespace] 0/0",
      "shop.test:8080/tenants/{tenant}/rpc grpc:/ [transport] 0/0",
      "shop.test:8080/tenants/{tenant}/rpc grpc:/acme [namespace] 0/0",
      "shop.test:8080/tenants/{tenant}/rpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:8080/tenants/{tenant}/rpc grpc:/acme.Orders/Get [operation] 2/1",
    ]);
    expect(read.rows).toEqual([
      [
        read.observed,
        "shop.test:8080/tenants/{tenant}/rpc grpc:/acme.Orders/Get",
      ],
    ]);
    expect(read.orphans).toEqual([]);
  });

  test("record_asset says where the asset went: the result names its node by path and the node of the operation it declared, as bit keeps the key; the event carries both; a replay answers the same", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const order = yield* endpoint(store, "GET", "/orders/101");
        const resourceInput = {
          operationId: nextOperation(),
          kind: "endpoint" as const,
          url: `${BASE}/mcp`,
          method: "POST",
          note: "found while testing",
          operation: {
            protocol: "mcp" as const,
            key: "resources/read order://201",
          },
        };
        const resource = yield* store.recordAsset(CALLER, resourceInput);
        const replayed = yield* store.recordAsset(CALLER, resourceInput);
        const grpc = yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "acme.v1.Orders/Get",
        });
        const rest = yield* endpoint(store, "GET", "/orders/102", {
          protocol: "rest",
          key: "GET /orders/{id}",
        });
        const host = yield* store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "host",
          url: BASE,
          method: null,
          note: "found while testing",
        });
        const events = yield* sql<{
          payload: string;
        }>`SELECT payload FROM events WHERE kind = 'asset.recorded'
           ORDER BY sequence`;
        return {
          results: [order, resource, replayed, grpc, rest, host].map(
            (result) => ({
              node: result.node,
              operationNode: result.operationNode,
              replayed: result.replayed,
            }),
          ),
          events: events.map((event) => {
            const payload = JSON.parse(event.payload) as Record<
              string,
              unknown
            >;
            return { node: payload["node"], operation: payload["operation"] };
          }),
        };
      }),
    );
    const ORDERS = "GET shop.test:8080/orders/{id}";
    const MCP = "POST shop.test:8080/mcp";
    const RESOURCE = `${MCP} mcp:resources/read order://{id}`;
    const GRPC = "shop.test:8080 grpc:/acme.v1.Orders/Get";
    expect(read.results).toEqual([
      // The asset is /orders/101; its node is the template it landed in.
      { node: ORDERS, operationNode: undefined, replayed: false },
      // Sent as order://201, kept as the template: the result says so.
      { node: MCP, operationNode: RESOURCE, replayed: false },
      { node: MCP, operationNode: RESOURCE, replayed: true },
      // A gRPC method is the asset's own node, so there is no second one to name.
      { node: GRPC, operationNode: undefined, replayed: false },
      // rest adds no node.
      { node: ORDERS, operationNode: undefined, replayed: false },
      { node: "shop.test:8080", operationNode: undefined, replayed: false },
    ]);
    // One event per write (the replay wrote nothing), each with the node; the declared
    // operation is there as bit keeps it, and a rest declaration, which is no node, is not.
    expect(read.events).toEqual([
      { node: ORDERS, operation: undefined },
      {
        node: MCP,
        operation: {
          protocol: "mcp",
          key: "resources/read order://{id}",
          node: RESOURCE,
        },
      },
      {
        node: GRPC,
        operation: {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
          node: GRPC,
        },
      },
      { node: ORDERS, operation: undefined },
      { node: "shop.test:8080", operation: undefined },
    ]);
  });

  test("an endpoint is a gRPC method or it carries other protocols' operations, never both: the declaration that would make it both is refused with why and what to send, and nothing is written", async () => {
    const GRPC = { protocol: "grpc", key: "/a.B/M" } as const;
    const GRAPHQL = { protocol: "graphql", key: "Query.orders" } as const;
    const link = (
      path: string,
      declared?: {
        readonly protocol: "grpc" | "graphql";
        readonly key: string;
      },
    ) => ({
      url: `${BASE}${path}`,
      method: "POST",
      relation: "tested" as const,
      ...(declared === undefined ? {} : { operation: declared }),
    });
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const counts = Effect.gen(function* () {
          return {
            assets: yield* count(sql, "assets"),
            discoveries: yield* count(sql, "asset_discoveries"),
            nodes: yield* count(sql, "surface_nodes"),
            rows: yield* count(sql, "observation_nodes"),
            observations: yield* count(sql, "observations"),
            receipts: yield* count(sql, "command_receipts"),
            events: yield* count(sql, "events"),
          };
        });
        // One endpoint carries GraphQL and JSON-RPC: a gateway does, and that is no
        // contradiction. An observation is recorded on its GraphQL operation.
        yield* endpoint(store, "POST", "/a.B/M", GRAPHQL);
        yield* endpoint(store, "POST", "/a.B/M", {
          protocol: "jsonrpc",
          key: "orders.list",
        });
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [link("/a.B/M", GRAPHQL)],
          }),
        );
        // Another endpoint is a gRPC method.
        yield* endpoint(store, "POST", "/c.D/N", {
          protocol: "grpc",
          key: "/c.D/N",
        });
        const before = { tree: yield* treeLines(store), counts: yield* counts };
        const refusals = {
          // gRPC on the endpoint that carries GraphQL and JSON-RPC.
          grpcAsset: yield* refused(endpoint(store, "POST", "/a.B/M", GRPC)),
          grpcObservation: yield* refused(
            store.recordObservation(
              CALLER,
              multiCaseInput({
                operationId: nextOperation(),
                assets: [link("/login"), link("/a.B/M", GRPC)],
              }),
            ),
          ),
          // GraphQL on the endpoint that is a gRPC method.
          graphqlAsset: yield* refused(
            endpoint(store, "POST", "/c.D/N", GRAPHQL),
          ),
          graphqlObservation: yield* refused(
            store.recordObservation(
              CALLER,
              multiCaseInput({
                operationId: nextOperation(),
                assets: [link("/c.D/N", GRAPHQL)],
              }),
            ),
          ),
          // One observation listing a new endpoint both ways, in either order.
          bothWays: yield* refused(
            store.recordObservation(
              CALLER,
              multiCaseInput({
                operationId: nextOperation(),
                assets: [
                  link("/e.F/O", { protocol: "grpc", key: "/e.F/O" }),
                  { ...link("/e.F/O", GRAPHQL), relation: "used" },
                ],
              }),
            ),
          ),
          bothWaysReversed: yield* refused(
            store.recordObservation(
              CALLER,
              multiCaseInput({
                operationId: nextOperation(),
                assets: [
                  link("/e.F/O", GRAPHQL),
                  link("/e.F/O", { protocol: "grpc", key: "/e.F/O" }),
                ],
              }),
            ),
          ),
        };
        const after = { tree: yield* treeLines(store), counts: yield* counts };
        // What is no contradiction still goes through: the same declaration again, `rest`
        // on a gRPC method, and a plain link to one.
        yield* endpoint(store, "POST", "/c.D/N", {
          protocol: "grpc",
          key: "c.D/N",
        });
        yield* endpoint(store, "POST", "/c.D/N", {
          protocol: "rest",
          key: "POST /c.D/N",
        });
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: nextOperation(),
            assets: [link("/c.D/N"), link("/a.B/M", GRAPHQL)],
          }),
        );
        return { before, refusals, after, later: yield* treeLines(store) };
      }),
    );
    expect(read.before.tree).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080 grpc:/ [transport] 0/0",
      "shop.test:8080 grpc:/c [namespace] 0/0",
      "shop.test:8080 grpc:/c.D [namespace] 0/0",
      "shop.test:8080 grpc:/c.D/N [operation] 1/0",
      "shop.test:8080/a.B [namespace] 0/0",
      "shop.test:8080/a.B/M [namespace] 0/0",
      "POST shop.test:8080/a.B/M [transport] 1/0",
      "POST shop.test:8080/a.B/M graphql:Query [namespace] 0/0",
      "POST shop.test:8080/a.B/M graphql:Query.orders [operation] 0/1",
      "POST shop.test:8080/a.B/M jsonrpc:orders [namespace] 0/0",
      "POST shop.test:8080/a.B/M jsonrpc:orders.list [operation] 0/0",
    ]);
    // Six refusals, and the file is what it was: no asset, discovery, node, row,
    // observation, receipt or event.
    expect(read.after).toEqual(read.before);
    expect(read.refusals.grpcAsset.reason).toBe("invalid");
    expect(read.refusals.grpcAsset.detail).toBe(
      "operation: this endpoint already carries graphql and jsonrpc operations, so it cannot also be the gRPC method /a.B/M: a gRPC method is the whole endpoint and carries nothing else. Declare what it carries as graphql or jsonrpc, or leave operation out. Nothing was recorded",
    );
    expect(read.refusals.grpcObservation.detail).toBe(
      "assets[1].operation: this endpoint already carries graphql and jsonrpc operations, so it cannot also be the gRPC method /a.B/M: a gRPC method is the whole endpoint and carries nothing else. Declare what it carries as graphql or jsonrpc, or leave operation out. Nothing was recorded: fix that entry's operation or leave it out, and send the observation again",
    );
    expect(read.refusals.graphqlAsset.detail).toBe(
      "operation: this endpoint is recorded as the gRPC method /c.D/N, which is the whole endpoint: it carries no graphql operation. Send protocol grpc with key /c.D/N, or leave operation out. Nothing was recorded",
    );
    expect(read.refusals.graphqlObservation.detail).toContain(
      "assets[0].operation: this endpoint is recorded as the gRPC method /c.D/N",
    );
    for (const refusal of [
      read.refusals.bothWays,
      read.refusals.bothWaysReversed,
    ]) {
      expect(refusal.detail).toBe(
        "assets[1].operation: this observation lists POST http://shop.test:8080/e.F/O as the gRPC method /e.F/O and with a graphql operation; a gRPC method is the whole endpoint and carries nothing else, so it is one or the other. Nothing was recorded: fix that entry's operation or leave it out, and send the observation again",
      );
    }
    // The gRPC method took the plain link, and the gateway its GraphQL operation again.
    expect(read.later).toContain("shop.test:8080 grpc:/c.D/N [operation] 1/1");
    expect(read.later).toContain(
      "POST shop.test:8080/a.B/M graphql:Query.orders [operation] 0/2",
    );
    expect(read.later).toHaveLength(read.before.tree.length);
  });

  test("a triaged positive: a contradicting declaration is refused before a triage run is spent; one that only arises while the triager runs does not fail the settle, and is recorded on the asset's own node", async () => {
    const positive = (operationId: string, path: string) =>
      multiCaseInput({
        operationId,
        outcome: "positive",
        assets: [
          {
            url: `${BASE}${path}`,
            method: "POST",
            relation: "tested",
            operation: { protocol: "graphql", key: "Query.orders" },
          },
        ],
      });
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/c.D/N", {
          protocol: "grpc",
          key: "/c.D/N",
        });
        // Known before the triage: refused, and no claim is persisted.
        const known = yield* refused(
          store.beginTriage(CALLER, positive("tri-known", "/c.D/N")),
        );
        const claims = yield* count(sql, "observation_triage");
        // Not known yet: the endpoint is new when the claim is accepted …
        const begun = yield* store.beginTriage(
          CALLER,
          positive("tri-late", "/e.F/O"),
        );
        if (begun._tag !== "started")
          return yield* Effect.die(new Error(`not started: ${begun._tag}`));
        // … and another call declares it a gRPC method while the triager runs.
        yield* endpoint(store, "POST", "/e.F/O", {
          protocol: "grpc",
          key: "/e.F/O",
        });
        const settled = yield* store.settleTriage(begun.triageId, {
          status: "valid",
          reason: "holds",
        });
        const byId = new Map(
          (yield* store.surfaceTree(TARGET)).map((node) => [
            node.nodeId,
            node.path,
          ]),
        );
        const rows = yield* sql<{
          node_id: string;
        }>`SELECT node_id FROM observation_nodes`;
        return {
          known,
          claims,
          settled: settled._tag,
          tree: yield* treeLines(store),
          rows: rows.map((row) => byId.get(row.node_id)),
        };
      }),
    );
    expect(read.known.detail).toContain(
      "assets[0].operation: this endpoint is recorded as the gRPC method /c.D/N",
    );
    expect(read.claims).toBe(0);
    expect(read.settled).toBe("recorded");
    // No `grpc:/e.F/O.graphql:…` node: the row is on the method the asset hangs on.
    expect(read.tree).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080 grpc:/ [transport] 0/0",
      "shop.test:8080 grpc:/c [namespace] 0/0",
      "shop.test:8080 grpc:/c.D [namespace] 0/0",
      "shop.test:8080 grpc:/c.D/N [operation] 1/0",
      "shop.test:8080 grpc:/e [namespace] 0/0",
      "shop.test:8080 grpc:/e.F [namespace] 0/0",
      "shop.test:8080 grpc:/e.F/O [operation] 1/1",
    ]);
    expect(read.rows).toEqual(["shop.test:8080 grpc:/e.F/O"]);
  });

  test("the importer's assets get nodes too, in its own transaction", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.importAsset(OPERATOR, {
          operationId: "import-1",
          kind: "host",
          url: "https://api.shop.test",
          method: null,
          sourceUrl: "https://bounty.test/shop",
          note: "the in-scope table's first row",
        });
        yield* store.importAsset(OPERATOR, {
          operationId: "import-2",
          kind: "endpoint",
          url: "https://api.shop.test/v2/orders/9",
          method: "GET",
          sourceUrl: "https://bounty.test/shop",
          note: "named in the policy text",
        });
        // A worker finding the same endpoint merges onto the asset and its node.
        yield* store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "endpoint",
          url: "https://API.shop.test:443/v2/orders/9?x=1",
          method: "get",
          note: "seen in the app",
        });
        return yield* treeLines(store);
      }),
    );
    expect(read).toEqual([
      "api.shop.test:443 [host] 1/0",
      "api.shop.test:443/v2 [namespace] 0/0",
      "api.shop.test:443/v2/orders [namespace] 0/0",
      "api.shop.test:443/v2/orders/{id} [namespace] 0/0",
      "GET api.shop.test:443/v2/orders/{id} [operation] 1/0",
    ]);
  });
});

describe("the nodes an observation is recorded on", () => {
  const GRAPHQL = `${BASE}/graphql`;

  test("one POST /graphql asset carries a query and a mutation in one observation: one asset link, two nodes; a plain link is recorded on the asset's own node; a replay writes nothing more", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const input = multiCaseInput({
          operationId: "obs-graphql",
          assets: [
            { url: `${BASE}/login`, method: "POST", relation: "used" },
            {
              url: GRAPHQL,
              method: "POST",
              relation: "tested",
              operation: { protocol: "graphql", key: "Query.orders" },
            },
            {
              url: `${GRAPHQL}?op=refund`,
              method: "post",
              relation: "tested",
              operation: { protocol: "graphql", key: "Mutation.refundOrder" },
            },
            // The same operation again: one row.
            {
              url: GRAPHQL,
              method: "POST",
              relation: "tested",
              operation: { protocol: "graphql", key: "Query.orders" },
            },
            {
              url: `${BASE}/api/orders/17`,
              method: "GET",
              relation: "tested",
            },
            { url: BASE, relation: "used" },
          ],
        });
        const recorded = yield* store.recordObservation(CALLER, input);
        const replayed = yield* store.recordObservation(CALLER, input);
        // The transport itself, with nothing declared: recorded on the transport.
        const plain = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-plain",
            assets: [{ url: GRAPHQL, method: "POST", relation: "tested" }],
          }),
        );
        const tree = yield* store.surfaceTree(TARGET);
        const byId = new Map(tree.map((node) => [node.nodeId, node.path]));
        const rows = yield* sql<{
          observation_id: string;
          node_id: string;
          relation: string;
          position: number;
        }>`SELECT observation_id, node_id, relation, position
             FROM observation_nodes ORDER BY observation_id, position`;
        return {
          recorded,
          replayed: replayed.replayed,
          plain: plain.observationId,
          tree,
          rows: rows.map((row) => [
            row.observation_id,
            row.position,
            row.relation,
            byId.get(row.node_id),
          ]),
          links: yield* count(sql, "observation_assets"),
          surface: yield* store.surfaceLinksForGoal("goal-1"),
        };
      }),
    );
    const id = read.recorded.observationId;
    expect(read.replayed).toBe(true);
    // Four assets linked by the first observation — the endpoint once — and one by the second.
    expect(read.recorded.assets?.map((asset) => asset.identity)).toEqual([
      "POST http://shop.test:8080/login",
      "POST http://shop.test:8080/graphql",
      "GET http://shop.test:8080/api/orders/17",
      "shop.test:8080",
    ]);
    expect(read.links).toBe(5);
    expect(read.rows).toEqual([
      [id, 0, "used", "POST shop.test:8080/login"],
      [id, 1, "tested", "POST shop.test:8080/graphql graphql:Query.orders"],
      [
        id,
        2,
        "tested",
        "POST shop.test:8080/graphql graphql:Mutation.refundOrder",
      ],
      [id, 3, "tested", "GET shop.test:8080/api/orders/{id}"],
      [id, 4, "used", "shop.test:8080"],
      [read.plain, 0, "tested", "POST shop.test:8080/graphql"],
    ]);
    expect(lines(read.tree)).toEqual([
      "shop.test:8080 [host] 1/1",
      "shop.test:8080/api [namespace] 0/0",
      "shop.test:8080/api/orders [namespace] 0/0",
      "shop.test:8080/api/orders/{id} [namespace] 0/0",
      "GET shop.test:8080/api/orders/{id} [operation] 1/1",
      "shop.test:8080/graphql [namespace] 0/0",
      "POST shop.test:8080/graphql [transport] 1/1",
      "POST shop.test:8080/graphql graphql:Mutation [namespace] 0/0",
      "POST shop.test:8080/graphql graphql:Mutation.refundOrder [operation] 0/1",
      "POST shop.test:8080/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/graphql graphql:Query.orders [operation] 0/1",
      "shop.test:8080/login [namespace] 0/0",
      "POST shop.test:8080/login [operation] 1/1",
    ]);
    // Below a node an observation counts once, however many of its nodes are there.
    expect(
      read.tree.find((node) => node.path === "POST shop.test:8080/graphql"),
    ).toMatchObject({ observations: 1, observationsBelow: 2 });
    expect(read.tree[0]).toMatchObject({
      observationsBelow: 2,
      assetsBelow: 4,
    });

    // What the goal briefing reads: where each endpoint hangs, and what was declared.
    const graphql = read.recorded.assets?.[1]?.assetId ?? "";
    const order = read.recorded.assets?.[2]?.assetId ?? "";
    expect(read.surface.assets.get(graphql)).toMatchObject({
      method: "POST",
      location: "/graphql",
    });
    expect(read.surface.assets.get(order)).toMatchObject({
      method: "GET",
      location: "/api/orders/{id}",
    });
    expect(
      read.surface.operations.get(surfaceLinkKey(id, graphql, "tested")),
    ).toEqual(["graphql:Query.orders", "graphql:Mutation.refundOrder"]);
    expect(
      read.surface.operations.get(
        surfaceLinkKey(read.plain, graphql, "tested"),
      ),
    ).toBeUndefined();
    // A host asset has no placement: the briefing names a host by its identity.
    expect(read.surface.assets.size).toBe(3);
  });

  test("a bad operation key refuses the whole observation, naming the entry, and nothing is written; an operation on a host is refused too", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const bad = yield* refused(
          store.recordObservation(
            CALLER,
            multiCaseInput({
              operationId: "obs-bad",
              assets: [
                { url: `${BASE}/login`, method: "POST", relation: "used" },
                {
                  url: GRAPHQL,
                  method: "POST",
                  relation: "tested",
                  operation: { protocol: "graphql", key: "refundOrder" },
                },
              ],
            }),
          ),
        );
        const onHost = yield* refused(
          store.recordObservation(
            CALLER,
            multiCaseInput({
              operationId: "obs-host",
              assets: [
                {
                  url: BASE,
                  relation: "tested",
                  operation: { protocol: "jsonrpc", key: "ping" },
                },
              ],
            }),
          ),
        );
        return {
          bad,
          onHost,
          observations: yield* count(sql, "observations"),
          assets: yield* count(sql, "assets"),
          nodes: yield* count(sql, "surface_nodes"),
          rows: yield* count(sql, "observation_nodes"),
          receipts: yield* count(sql, "command_receipts"),
        };
      }),
    );
    expect(read.bad.reason).toBe("invalid");
    expect(read.bad.detail).toContain(
      "assets[1].operation: 'refundOrder' is not a GraphQL schema coordinate",
    );
    expect(read.bad.detail).toContain("Nothing was recorded");
    expect(read.onHost.detail).toContain(
      "assets[0].operation: a host carries no operation",
    );
    expect(read).toMatchObject({
      observations: 0,
      assets: 0,
      nodes: 0,
      rows: 0,
      receipts: 0,
    });
  });
});

describe("resolving a node path", () => {
  test("a path resolves by exact match, whitespace aside; an asset's own raw path resolves to the node it hangs on; an unknown one is refused naming the nearest paths that exist", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        const empty = yield* surfaceRefused(
          store.resolveSurfacePath(TARGET, "GET shop.test:8080/api/orders"),
        );
        yield* endpoint(store, "GET", "/api/orders/17");
        yield* endpoint(store, "GET", "/api/orders");
        yield* endpoint(store, "POST", "/api/cart");
        yield* endpoint(store, "POST", "/graphql", {
          protocol: "graphql",
          key: "Mutation.refundOrder",
        });
        return {
          empty,
          exact: yield* store.resolveSurfacePath(
            TARGET,
            "  GET   shop.test:8080/api/orders/{id} ",
          ),
          namespace: yield* store.resolveSurfacePath(
            TARGET,
            "shop.test:8080/api/orders",
          ),
          declared: yield* store.resolveSurfacePath(
            TARGET,
            "POST shop.test:8080/graphql graphql:Mutation.refundOrder",
          ),
          // An asset's raw path names the node the asset hangs on (ST1 review 1, N4; ST2):
          // with the host as a node path prints it, and as the asset's own identity.
          raw: yield* store.resolveSurfacePath(
            TARGET,
            "GET shop.test:8080/api/orders/17",
          ),
          identity: yield* store.resolveSurfacePath(
            TARGET,
            "GET http://shop.test:8080/api/orders/17",
          ),
          // A word nothing was recorded under is no asset's path: refused, the template
          // among the nearest.
          unrecorded: yield* surfaceRefused(
            store.resolveSurfacePath(
              TARGET,
              "GET shop.test:8080/api/orders/latest",
            ),
          ),
          // No host: the words still find it.
          bare: yield* surfaceRefused(
            store.resolveSurfacePath(TARGET, "Mutation.refundOrder"),
          ),
          // Case matters in a path.
          cased: yield* surfaceRefused(
            store.resolveSurfacePath(TARGET, "get shop.test:8080/api/orders"),
          ),
          other: yield* surfaceRefused(
            store.resolveSurfacePath("target-2", "shop.test:8080"),
          ),
        };
      }),
    );
    expect(read.empty).toMatchObject({ reason: "unknown_path", nearest: [] });
    expect(read.empty.detail).toContain("this target's tree has no node yet");
    expect(read.exact).toMatchObject({
      path: "GET shop.test:8080/api/orders/{id}",
      level: "operation",
      assets: 1,
    });
    expect(read.namespace.level).toBe("namespace");
    expect(read.declared).toMatchObject({
      level: "operation",
      key: "refundOrder",
    });
    expect(read.raw.path).toBe("GET shop.test:8080/api/orders/{id}");
    expect(read.identity.path).toBe("GET shop.test:8080/api/orders/{id}");
    expect(read.unrecorded.reason).toBe("unknown_path");
    expect(read.unrecorded.nearest[0]).toBe("GET shop.test:8080/api/orders");
    expect(read.unrecorded.nearest).toContain(
      "GET shop.test:8080/api/orders/{id}",
    );
    expect(read.unrecorded.nearest).toHaveLength(3);
    expect(read.unrecorded.detail).toBe(
      `No node has the path 'GET shop.test:8080/api/orders/latest'. The nearest that exist: ${read.unrecorded.nearest.join("; ")}. Pass a path exactly as bit printed it.`,
    );
    expect(read.bare.nearest[0]).toBe(
      "POST shop.test:8080/graphql graphql:Mutation.refundOrder",
    );
    expect(read.cased.nearest[0]).toBe("GET shop.test:8080/api/orders");
    // Another target's tree is not this one's.
    expect(read.other.nearest).toEqual([]);
  });

  test("nearest paths: most shared words, then fewest extra, then the longest shared start", () => {
    const existing = [
      "shop.test:8080",
      "shop.test:8080/api",
      "shop.test:8080/api/orders",
      "GET shop.test:8080/api/orders",
      "GET shop.test:8080/api/orders/{id}",
      "POST shop.test:8080/api/cart",
    ];
    expect(nearestPaths("GET shop.test:8080/api/orders/17", existing)).toEqual([
      "GET shop.test:8080/api/orders",
      "GET shop.test:8080/api/orders/{id}",
      "shop.test:8080/api/orders",
    ]);
    expect(nearestPaths("/api/cart", existing, 1)).toEqual([
      "POST shop.test:8080/api/cart",
    ]);
    expect(nearestPaths("anything", [])).toEqual([]);
  });
});

describe("the operator merges path segments into a template", () => {
  test("two literal segments become one named template: their subtrees merge, assets and observation rows move, an event is logged, and a later asset under a merged segment lands in the template while another literal stays its own node", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/users/alice");
        yield* endpoint(store, "GET", "/users/bob");
        yield* endpoint(store, "GET", "/users/alice/orders/3");
        yield* endpoint(store, "PUT", "/users/bob/avatar");
        yield* endpoint(store, "GET", "/users/search");
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-users",
            assets: [
              { url: `${BASE}/users/alice`, method: "GET", relation: "tested" },
              { url: `${BASE}/users/bob`, method: "GET", relation: "tested" },
            ],
          }),
        );
        const before = yield* treeLines(store);
        const merged = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
          name: "user",
        });
        const after = yield* store.surfaceTree(TARGET);
        // Recorded later: `alice` belongs to the template now, `carol` was never merged.
        yield* endpoint(store, "DELETE", "/users/alice");
        yield* endpoint(store, "GET", "/users/carol");
        const later = yield* treeLines(store);
        const events = yield* sql<{
          kind: string;
          caller_scope: string;
          payload: string;
        }>`SELECT kind, caller_scope, payload FROM events
            WHERE kind LIKE 'surface.%'`;
        return {
          observed: observed.observationId,
          before,
          merged,
          after,
          later,
          events,
          rules: yield* sql<{
            segment: string;
          }>`SELECT segment FROM surface_segment_rules ORDER BY segment`,
          rows: yield* count(sql, "observation_nodes"),
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
        };
      }),
    );
    expect(read.before).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/users [namespace] 0/0",
      "shop.test:8080/users/alice [namespace] 0/0",
      "GET shop.test:8080/users/alice [operation] 1/1",
      "shop.test:8080/users/alice/orders [namespace] 0/0",
      "shop.test:8080/users/alice/orders/{id} [namespace] 0/0",
      "GET shop.test:8080/users/alice/orders/{id} [operation] 1/0",
      "shop.test:8080/users/bob [namespace] 0/0",
      "GET shop.test:8080/users/bob [operation] 1/1",
      "shop.test:8080/users/bob/avatar [namespace] 0/0",
      "PUT shop.test:8080/users/bob/avatar [operation] 1/0",
      "shop.test:8080/users/search [namespace] 0/0",
      "GET shop.test:8080/users/search [operation] 1/0",
    ]);
    expect(read.merged).toBe("shop.test:8080/users/{user}");
    expect(lines(read.after)).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/users [namespace] 0/0",
      "shop.test:8080/users/search [namespace] 0/0",
      "GET shop.test:8080/users/search [operation] 1/0",
      "shop.test:8080/users/{user} [namespace] 0/0",
      // Both GET nodes are one, with both assets; the observation counts once.
      "GET shop.test:8080/users/{user} [operation] 2/1",
      "shop.test:8080/users/{user}/avatar [namespace] 0/0",
      "PUT shop.test:8080/users/{user}/avatar [operation] 1/0",
      "shop.test:8080/users/{user}/orders [namespace] 0/0",
      "shop.test:8080/users/{user}/orders/{id} [namespace] 0/0",
      "GET shop.test:8080/users/{user}/orders/{id} [operation] 1/0",
    ]);
    const template = read.after.find(
      (node) => node.path === "shop.test:8080/users/{user}",
    );
    expect(template).toMatchObject({
      template: true,
      // The operator made it: inference does not send id-like segments here.
      inferredTemplate: false,
      members: [
        { segment: "alice", assets: 2 },
        { segment: "bob", assets: 2 },
      ],
    });
    // One row per asset link, as before: the observation's two rows are on one node now.
    expect(read.rows).toBe(2);
    expect(read.later).toContain(
      "DELETE shop.test:8080/users/{user} [operation] 1/0",
    );
    expect(read.later).toContain(
      "GET shop.test:8080/users/carol [operation] 1/0",
    );
    expect(read.later.some((line) => line.includes("/users/alice"))).toBe(
      false,
    );
    expect(read.rules.map((rule) => rule.segment)).toEqual(["alice", "bob"]);
    expect(read.events).toHaveLength(1);
    expect(read.events[0]).toMatchObject({
      kind: "surface.merged",
      caller_scope: `${TARGET}/operator`,
    });
    expect(JSON.parse(read.events[0]?.payload ?? "{}")).toMatchObject({
      merged: ["shop.test:8080/users/alice", "shop.test:8080/users/bob"],
      into: "shop.test:8080/users/{user}",
    });
    expect(read.orphans).toEqual([]);
  });

  test("merging into the inferred template keeps its name and its inference; one literal alone becomes a template; a template can be renamed, and id-like segments still land in it", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/orders/1");
        yield* endpoint(store, "GET", "/orders/latest");
        yield* endpoint(store, "GET", "/reports/q3");
        // A literal into the inferred `{id}`: no name given, so the template keeps its own.
        const first = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/orders/latest`, `${HOST}/orders/{id}`],
        });
        // One literal alone, no name: it becomes `{id}`.
        const alone = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/reports/q3`],
        });
        // Renaming a template is a merge of it alone under a new name.
        const renamed = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/orders/{id}`],
          name: "order",
        });
        yield* endpoint(store, "GET", "/orders/2");
        yield* endpoint(store, "GET", "/reports/9");
        const tree = yield* store.surfaceTree(TARGET);
        return { first, alone, renamed, tree };
      }),
    );
    expect(read.first).toBe("shop.test:8080/orders/{id}");
    expect(read.alone).toBe("shop.test:8080/reports/{id}");
    expect(read.renamed).toBe("shop.test:8080/orders/{order}");
    expect(lines(read.tree)).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/orders [namespace] 0/0",
      "shop.test:8080/orders/{order} [namespace] 0/0",
      "GET shop.test:8080/orders/{order} [operation] 3/0",
      "shop.test:8080/reports [namespace] 0/0",
      "shop.test:8080/reports/{id} [namespace] 0/0",
      "GET shop.test:8080/reports/{id} [operation] 2/0",
    ]);
    expect(
      read.tree
        .filter((node) => node.template)
        .map((node) => [node.key, node.inferredTemplate, node.members]),
    ).toEqual([
      [
        "/{order}",
        true,
        [
          { segment: "1", assets: 1 },
          { segment: "2", assets: 1 },
          { segment: "latest", assets: 1 },
        ],
      ],
      // The operator made it, and it is where ids under /reports go: the flag says so.
      [
        "/{id}",
        true,
        [
          { segment: "9", assets: 1 },
          { segment: "q3", assets: 1 },
        ],
      ],
    ]);
  });

  /** The templates of a tree: `path inferred|operator members`. */
  const templates = (nodes: readonly SurfaceNodeView[]) =>
    nodes
      .filter((node) => node.template)
      .map(
        (node) =>
          `${node.path} ${node.inferredTemplate ? "inferred" : "operator"} ${node.members.map((member) => member.segment).join(",")}`,
      );

  test("where ids land follows the segments: an operator-made {id} is the inferred template and stays it through a rename, and a merge that takes the inferred template in leaves the flag on the result in either argument order — no second template appears", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        // /orders: no template yet. The operator makes `{id}` out of one literal.
        yield* endpoint(store, "GET", "/orders/latest");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/orders/latest`],
        });
        const made = templates(yield* store.surfaceTree(TARGET));
        // Renamed, it still takes the ids: one template, not a new `{id}` beside it.
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/orders/{id}`],
          name: "order",
        });
        yield* endpoint(store, "GET", "/orders/104");

        // /a and /b: an inferred `{id}` and an operator's `{name}`, merged in both orders.
        for (const parent of ["a", "b"]) {
          yield* endpoint(store, "GET", `/${parent}/1`);
          yield* endpoint(store, "GET", `/${parent}/x`);
          yield* store.mergeSurfaceNodes(TARGET, {
            paths: [`${HOST}/${parent}/x`],
            name: "name",
          });
        }
        const first = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/a/{id}`, `${HOST}/a/{name}`],
        });
        const second = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/b/{name}`, `${HOST}/b/{id}`],
        });
        // /c: the inferred template renamed onto a sibling that exists.
        yield* endpoint(store, "GET", "/c/1");
        yield* endpoint(store, "GET", "/c/x");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/c/x`],
          name: "slug",
        });
        const third = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/c/{id}`],
          name: "slug",
        });
        // The next id under each.
        yield* endpoint(store, "GET", "/a/2");
        yield* endpoint(store, "GET", "/b/2");
        yield* endpoint(store, "GET", "/c/2");

        // /d: the inferred template renamed, then a literal made `{id}` beside it: that
        // one is the operator's own, and ids keep going where they went.
        yield* endpoint(store, "GET", "/d/1");
        yield* endpoint(store, "GET", "/d/q3");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/d/{id}`],
          name: "doc",
        });
        yield* store.mergeSurfaceNodes(TARGET, { paths: [`${HOST}/d/q3`] });
        yield* endpoint(store, "GET", "/d/2");
        return {
          made,
          first,
          second,
          third,
          templates: templates(yield* store.surfaceTree(TARGET)),
        };
      }),
    );
    expect(read.made).toEqual(["shop.test:8080/orders/{id} inferred latest"]);
    expect(read.first).toBe("shop.test:8080/a/{id}");
    expect(read.second).toBe("shop.test:8080/b/{name}");
    expect(read.third).toBe("shop.test:8080/c/{slug}");
    expect(read.templates).toEqual([
      "shop.test:8080/a/{id} inferred 1,2,x",
      "shop.test:8080/b/{name} inferred 1,2,x",
      "shop.test:8080/c/{slug} inferred 1,2,x",
      "shop.test:8080/d/{doc} inferred 1,2",
      "shop.test:8080/d/{id} operator q3",
      "shop.test:8080/orders/{order} inferred 104,latest",
    ]);
  });

  test("merged subtrees keep one template for ids: two parents' inferred templates are one whatever each is named, and the template left when the inferred one is split away is found again by its name", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        // alice's ids are under `{order}` (the inferred template, renamed); bob's under `{id}`.
        yield* endpoint(store, "GET", "/u/alice/o/1");
        yield* endpoint(store, "GET", "/u/bob/o/2");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/u/alice/o/{id}`],
          name: "order",
        });
        const merged = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/u/bob`, `${HOST}/u/alice`],
          name: "user",
        });
        yield* endpoint(store, "GET", "/u/alice/o/3");
        const afterMerge = templates(yield* store.surfaceTree(TARGET));

        // /v: the inferred `{id}` renamed to `{doc}`, an operator's `{id}` made beside it,
        // then `{doc}` split away to nothing: `{id}` is where ids go now.
        yield* endpoint(store, "GET", "/v/1");
        yield* endpoint(store, "GET", "/v/q3");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/v/{id}`],
          name: "doc",
        });
        yield* store.mergeSurfaceNodes(TARGET, { paths: [`${HOST}/v/q3`] });
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/v/{doc}`,
          segments: ["1"],
        });
        const under = (prefix: string) =>
          Effect.map(store.surfaceTree(TARGET), (nodes) =>
            templates(nodes).filter((line) => line.includes(prefix)),
          );
        const afterSplit = yield* under("/v/");
        yield* endpoint(store, "GET", "/v/2");
        const later = yield* under("/v/");

        // /w: the same pair one level down, under a template. Splitting `1` out of
        // /w/{id} takes the only asset of /w/{id}/x/{doc} with it, and the node is deleted.
        yield* endpoint(store, "GET", "/w/1/x/5");
        yield* endpoint(store, "GET", "/w/2/x/q3");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/w/{id}/x/{id}`],
          name: "doc",
        });
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/w/{id}/x/q3`],
        });
        const nestedBefore = yield* under("/w/{id}/x/");
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/w/{id}`,
          segments: ["1"],
        });
        return {
          merged,
          afterMerge,
          afterSplit,
          later,
          nestedBefore,
          nestedAfter: yield* under("/w/"),
        };
      }),
    );
    expect(read.merged).toBe("shop.test:8080/u/{user}");
    // One template under /u/{user}/o — named as the first path's was, bob's — and the next
    // id is in it: not an `{order}` holding alice's ids beside an `{id}` holding the rest.
    expect(read.afterMerge).toEqual([
      "shop.test:8080/u/{user} operator alice,bob",
      "shop.test:8080/u/{user}/o/{id} inferred 1,2,3",
    ]);
    expect(read.afterSplit).toEqual(["shop.test:8080/v/{id} inferred q3"]);
    expect(read.later).toEqual(["shop.test:8080/v/{id} inferred 2,q3"]);
    expect(read.nestedBefore).toEqual([
      "shop.test:8080/w/{id}/x/{doc} inferred 5",
      "shop.test:8080/w/{id}/x/{id} operator q3",
    ]);
    // The copy under /w/1 is the inferred template there; what is left under /w/{id}/x is
    // the `{id}` alone, and it says it takes the ids now.
    expect(read.nestedAfter).toEqual([
      "shop.test:8080/w/1/x/{doc} inferred 5",
      "shop.test:8080/w/{id} inferred 2",
      "shop.test:8080/w/{id}/x/{id} inferred q3",
    ]);
  });

  test("subtrees that disagree about a segment are not merged: a segment that is its own node in one and inside a template in the other would be both, so the merge is refused naming the two, and goes through once they agree", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/u/alice/o/7");
        yield* endpoint(store, "GET", "/u/alice/o/8");
        yield* endpoint(store, "GET", "/u/bob/o/7");
        yield* endpoint(store, "GET", "/u/bob/o/8");
        // The operator's correction under alice: order 7 is its own thing.
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/u/alice/o/{id}`,
          segments: ["7"],
        });
        const before = {
          tree: yield* treeLines(store),
          rules: yield* count(sql, "surface_segment_rules"),
          events: yield* count(sql, "events"),
        };
        const refusals = [
          yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`${HOST}/u/alice`, `${HOST}/u/bob`],
              name: "user",
            }),
          ),
          yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`${HOST}/u/bob`, `${HOST}/u/alice`],
              name: "user",
            }),
          ),
        ];
        // The same disagreement two levels down, below two inferred templates that are
        // named differently: they become one node in a merge, so what is below them is
        // compared too.
        yield* endpoint(store, "GET", "/p/alice/o/1/x/7");
        yield* endpoint(store, "GET", "/p/alice/o/1/x/8");
        yield* endpoint(store, "GET", "/p/bob/o/2/x/7");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/p/alice/o/{id}`],
          name: "order",
        });
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/p/alice/o/{order}/x/{id}`,
          segments: ["7"],
        });
        const nested = yield* surfaceRefused(
          store.mergeSurfaceNodes(TARGET, {
            paths: [`${HOST}/p/bob`, `${HOST}/p/alice`],
          }),
        );
        const settled = (lines: readonly string[]): readonly string[] =>
          lines.filter((line) => !line.includes("/p"));
        const after = {
          tree: settled(yield* treeLines(store)),
          // Less the nested case's own: one rule (its split; a rename writes none), and
          // five events (three assets, the rename, the split).
          rules: (yield* count(sql, "surface_segment_rules")) - 1,
          events: (yield* count(sql, "events")) - 5,
        };
        // Make them agree, as the refusal says: 7 is its own node under bob too.
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/u/bob/o/{id}`,
          segments: ["7"],
        });
        const merged = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/u/alice`, `${HOST}/u/bob`],
          name: "user",
        });
        yield* endpoint(store, "DELETE", "/u/bob/o/7");
        yield* endpoint(store, "GET", "/u/carol/o/7");
        return {
          before,
          refusals,
          nested,
          after,
          merged,
          tree: settled(yield* treeLines(store)),
        };
      }),
    );
    // Apart from what the nested case itself recorded and corrected, nothing changed.
    expect(read.after).toEqual(read.before);
    expect(read.nested.detail).toContain(
      "These disagree about the segment '7': it is its own node at shop.test:8080/p/alice/o/{order}/x/7 and inside the template shop.test:8080/p/bob/o/{id}/x/{id}.",
    );
    for (const refusal of read.refusals) {
      expect(refusal.reason).toBe("invalid");
      expect(refusal.detail).toBe(
        "These disagree about the segment '7': it is its own node at shop.test:8080/u/alice/o/7 and inside the template shop.test:8080/u/bob/o/{id}. Merged, it would be both. Make them agree first — split '7' out of shop.test:8080/u/bob/o/{id}, or merge shop.test:8080/u/alice/o/7 into the template beside it, shop.test:8080/u/alice/o/{id} — then merge again. Nothing was changed.",
      );
    }
    expect(read.merged).toBe("shop.test:8080/u/{user}");
    // Segment 7 is one thing: a literal node, for alice's asset, bob's, and what came later
    // under a merged user. carol was never merged, and has her own inference.
    expect(read.tree).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/u [namespace] 0/0",
      "shop.test:8080/u/carol [namespace] 0/0",
      "shop.test:8080/u/carol/o [namespace] 0/0",
      "shop.test:8080/u/carol/o/{id} [namespace] 0/0",
      "GET shop.test:8080/u/carol/o/{id} [operation] 1/0",
      "shop.test:8080/u/{user} [namespace] 0/0",
      "shop.test:8080/u/{user}/o [namespace] 0/0",
      "shop.test:8080/u/{user}/o/7 [namespace] 0/0",
      "DELETE shop.test:8080/u/{user}/o/7 [operation] 1/0",
      "GET shop.test:8080/u/{user}/o/7 [operation] 2/0",
      "shop.test:8080/u/{user}/o/{id} [namespace] 0/0",
      "GET shop.test:8080/u/{user}/o/{id} [operation] 2/0",
    ]);
  });

  test("a merge the tree cannot do is refused in a sentence and changes nothing", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/users/alice");
        yield* endpoint(store, "GET", "/teams/red");
        yield* endpoint(store, "GET", "/users/");
        yield* endpoint(store, "GET", "/orders/1");
        const before = yield* treeLines(store);
        const refusals = {
          none: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, { paths: [] }),
          ),
          unknown: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
            }),
          ),
          operation: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`GET ${HOST}/users/alice`],
            }),
          ),
          host: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, { paths: [HOST] }),
          ),
          emptySegment: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, { paths: [`${HOST}/users/`] }),
          ),
          apart: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`${HOST}/users/alice`, `${HOST}/teams/red`],
            }),
          ),
          name: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, {
              paths: [`${HOST}/users/alice`],
              name: "user id",
            }),
          ),
          already: yield* surfaceRefused(
            store.mergeSurfaceNodes(TARGET, { paths: [`${HOST}/orders/{id}`] }),
          ),
        };
        return {
          before,
          after: yield* treeLines(store),
          refusals,
          rules: yield* count(sql, "surface_segment_rules"),
          events: yield* sql<{
            n: number;
          }>`SELECT COUNT(*) AS n FROM events WHERE kind LIKE 'surface.%'`,
        };
      }),
    );
    expect(read.after).toEqual(read.before);
    expect(read.rules).toBe(0);
    expect(read.events[0]?.n).toBe(0);
    expect(read.refusals.none.detail).toContain(
      "A merge needs at least one node path",
    );
    expect(read.refusals.unknown).toMatchObject({
      reason: "unknown_path",
      path: "shop.test:8080/users/bob",
    });
    // The node above comes first — every word of it is in the path — then its neighbours.
    expect(read.refusals.unknown.nearest).toEqual([
      "shop.test:8080/users/",
      "shop.test:8080/users",
      "shop.test:8080/users/alice",
    ]);
    expect(read.refusals.operation.detail).toContain(
      "GET shop.test:8080/users/alice is not a path segment",
    );
    expect(read.refusals.host.detail).toContain("is not a path segment");
    expect(read.refusals.emptySegment.detail).toContain(
      "is not a path segment",
    );
    expect(read.refusals.apart.detail).toContain(
      "shop.test:8080/users/alice and shop.test:8080/teams/red are not under the same node",
    );
    expect(read.refusals.name.detail).toContain(
      "'user id' cannot name a template",
    );
    expect(read.refusals.already.detail).toContain(
      "shop.test:8080/orders/{id} is already that template",
    );
    for (const refusal of Object.values(read.refusals)) {
      if (refusal.reason === "invalid")
        expect(refusal.detail).toContain("Nothing was changed.");
    }
  });
});

describe("a path is looked up the way it is saved (round graphids)", () => {
  const resolved = (store: Store, path: string) =>
    store.resolveSurfacePath(TARGET, path).pipe(
      Effect.map((view) => view.path),
      Effect.catchTag("SurfaceRefused", (refusal) =>
        Effect.succeed(refusal.detail),
      ),
    );
  /** Two exchanges with a parameter each, one shop with a template of its own name. */
  const merged = (store: Store) =>
    Effect.gen(function* () {
      for (const id of ["ex_1", "ex_2"])
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: `obs-${id}`,
            assets: [
              {
                url: `${BASE}/api/exchanges/${id}/members/m_1?role=a`,
                method: "GET",
                relation: "tested",
                members: ["query: role"],
              },
            ],
          }),
        );
      yield* endpoint(store, "POST", "/api/exchanges/join");
      yield* store.mergeSurfaceNodes(TARGET, {
        paths: [`${HOST}/api/exchanges/ex_1`, `${HOST}/api/exchanges/ex_2`],
      });
      // A second merge one level down, under the template the first one made.
      yield* store.mergeSurfaceNodes(TARGET, {
        paths: [`${HOST}/api/exchanges/ex_1/members/m_1`],
        name: "member",
      });
    });

  test("a path from before a merge names what holds it now: the folder, the endpoint and the parameter, through a merge at each depth", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* merged(store);
        return yield* Effect.forEach(
          [
            `${HOST}/api/exchanges/ex_2`,
            `${HOST}/api/exchanges/ex_2/members/m_1`,
            // No asset has this one as its raw path: the second exchange's, by hand.
            `GET ${HOST}/api/exchanges/ex_1/members/m_1`,
            `GET ${HOST}/api/exchanges/ex_2/members/m_1 query: role`,
            // Half old, half new.
            `GET ${HOST}/api/exchanges/{id}/members/m_1 query: role`,
          ],
          (path) => resolved(store, path),
        );
      }),
    );
    const folder = `${HOST}/api/exchanges/{id}`;
    const operation = `GET ${folder}/members/{member}`;
    expect(read).toEqual([
      folder,
      `${folder}/members/{member}`,
      operation,
      `${operation} query: role`,
      `${operation} query: role`,
    ]);
  });

  test("any {name} names the one template at its place; an exact name wins among several, and another is refused with them listed; with none the refusal is as before", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* merged(store);
        const one = yield* resolved(
          store,
          `GET ${HOST}/api/exchanges/{shop_id}/members/{id} query: role`,
        );
        const none = yield* resolved(store, `${HOST}/api/{id}`);
        yield* endpoint(store, "GET", "/api/exchanges/zed");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/api/exchanges/zed`],
          name: "slug",
        });
        return {
          one,
          none,
          exact: yield* resolved(store, `${HOST}/api/exchanges/{slug}`),
          several: yield* resolved(store, `${HOST}/api/exchanges/{shop_id}`),
        };
      }),
    );
    expect(read.one).toBe(
      `GET ${HOST}/api/exchanges/{id}/members/{member} query: role`,
    );
    expect(read.none).toStartWith(`No node has the path '${HOST}/api/{id}'`);
    expect(read.exact).toBe(`${HOST}/api/exchanges/{slug}`);
    expect(read.several).toContain(
      `several are at that place: ${HOST}/api/exchanges/{id}; ${HOST}/api/exchanges/{slug}. Name one of them.`,
    );
  });

  test("a word never falls into a template; an id nobody recorded does, by its shape alone", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/users/42");
        return yield* Effect.forEach(
          ["me", "ex_9", "43", "01ARZ3NDEKTSV4RRFFQ69G5FAV"],
          (segment) => resolved(store, `GET ${HOST}/users/${segment}`),
        );
      }),
    );
    expect(read[0]).toStartWith("No node has the path");
    expect(read[1]).toStartWith("No node has the path");
    expect(read.slice(2)).toEqual([
      `GET ${HOST}/users/{id}`,
      `GET ${HOST}/users/{id}`,
    ]);
  });

  test("an observation's node, a question's about, an intent's nodes and a move all take the old path", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* merged(store);
        const old = `GET ${HOST}/api/exchanges/ex_2/members/m_1`;
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-old",
            // Listed by another id: its raw path is not the one the call names.
            assets: [
              {
                url: `${BASE}/api/exchanges/ex_1/members/m_1`,
                method: "GET",
                relation: "tested",
              },
            ],
            node: `${HOST}/api/exchanges/ex_2`,
            untestedDimensions: [{ question: "And a viewer?", about: old }],
          }),
        );
        yield* addIntent(store, "intent-old", [old]);
        const moved = yield* store.moveObservation(CALLER, {
          observationId: observed.observationId,
          node: `${HOST}/api/exchanges/{shop_id}/members`,
        });
        return {
          placed: observed.placed,
          about: (yield* store.dimensionsForGoal("goal-1")).map(
            (each) => each.about,
          ),
          intent: yield* store.intentNodePaths("intent-old"),
          moved: moved.placed,
        };
      }),
    );
    const folder = `${HOST}/api/exchanges/{id}`;
    expect(read.placed).toStartWith(`placed on ${folder}: `);
    expect(read.about).toContain(`GET ${folder}/members/{member}`);
    expect(read.intent).toEqual([`GET ${folder}/members/{member}`]);
    expect(read.moved).toStartWith(`placed on ${folder}/members: `);
  });

  test("a ULID saved as a word before it was read as an id keeps its node: what is recorded on it later goes there, and another ULID goes to {id}", async () => {
    const old = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const tree = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/api/shops/old");
        yield* sql`UPDATE surface_nodes SET key = ${`/${old}`} WHERE key = '/old'`;
        yield* endpoint(store, "PUT", `/api/shops/${old}`);
        yield* endpoint(store, "GET", "/api/shops/01BX5ZZKBKACTAV9WEVGEMMVRZ");
        return yield* treeLines(store);
      }),
    );
    expect(tree.slice(3)).toEqual([
      `${HOST}/api/shops/${old} [namespace] 0/0`,
      `GET ${HOST}/api/shops/${old} [operation] 1/0`,
      `PUT ${HOST}/api/shops/${old} [operation] 1/0`,
      `${HOST}/api/shops/{id} [namespace] 0/0`,
      `GET ${HOST}/api/shops/{id} [operation] 1/0`,
    ]);
  });
});

describe("a round's butler merges by itself (round graphids)", () => {
  const BUTLER = `${TARGET}/butler/round-7`;
  const at = (segment: string) => `${HOST}/api/exchanges/${segment}`;
  const seeded = (store: Store, ...segments: readonly string[]) =>
    Effect.forEach(segments, (segment) =>
      endpoint(store, "GET", `/api/exchanges/${segment}`),
    );

  test("it needs no name, takes the template that is there, and its event is its round's and says who and what", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store, "ex_1", "ex_2", "join");
        const first = yield* store.mergeSurfaceNodes(
          TARGET,
          { paths: [at("ex_1"), at("ex_2")] },
          BUTLER,
        );
        // The operator's own name for it stays through the butler's next merges.
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [at("{id}")],
          name: "exchange",
        });
        yield* seeded(store, "ex_3", "ex_4", "ex_5");
        const later = [
          yield* store.mergeSurfaceNodes(
            TARGET,
            { paths: [at("ex_3"), at("ex_4")] },
            BUTLER,
          ),
          yield* store.mergeSurfaceNodes(
            TARGET,
            { paths: [at("ex_5"), at("{exchange}")] },
            BUTLER,
          ),
        ];
        return {
          first,
          later,
          tree: yield* treeLines(store),
          events: yield* sql<{
            caller_scope: string;
            payload: string;
          }>`SELECT caller_scope, payload FROM events
              WHERE kind = 'surface.merged' ORDER BY sequence`,
        };
      }),
    );
    expect(read.first).toBe(at("{id}"));
    expect(read.later).toEqual([at("{exchange}"), at("{exchange}")]);
    expect(read.tree.slice(3)).toEqual([
      `${at("join")} [namespace] 0/0`,
      `GET ${at("join")} [operation] 1/0`,
      `${at("{exchange}")} [namespace] 0/0`,
      `GET ${at("{exchange}")} [operation] 5/0`,
    ]);
    expect(read.events.map((event) => event.caller_scope)).toEqual([
      BUTLER,
      `${TARGET}/operator`,
      BUTLER,
      BUTLER,
    ]);
    expect(
      [0, 1, 3].map((index) => {
        const payload = JSON.parse(
          read.events[index]?.payload ?? "{}",
        ) as Record<string, unknown>;
        return [payload["by"], payload["merged"], payload["into"]];
      }),
    ).toEqual([
      ["butler", [at("ex_1"), at("ex_2")], at("{id}")],
      [undefined, [at("{id}")], at("{exchange}")],
      ["butler", [at("ex_5")], at("{exchange}")],
    ]);
  });

  test("it never undoes the operator and never merges one segment alone: a segment taken out, two templates, one value and a merge already made are each refused, and nothing changes", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* seeded(store, "ex_1", "ex_2", "ex_3", "odd");
        const alone = yield* surfaceRefused(
          store.mergeSurfaceNodes(TARGET, { paths: [at("odd")] }, BUTLER),
        );
        yield* store.mergeSurfaceNodes(
          TARGET,
          { paths: [at("ex_1"), at("ex_2"), at("odd")] },
          BUTLER,
        );
        yield* store.splitSurfaceTemplate(TARGET, {
          path: at("{id}"),
          segments: ["odd"],
        });
        const before = yield* treeLines(store);
        const refusals = [
          alone,
          yield* surfaceRefused(
            store.mergeSurfaceNodes(
              TARGET,
              { paths: [at("odd"), at("ex_3")] },
              BUTLER,
            ),
          ),
          yield* surfaceRefused(
            store.mergeSurfaceNodes(
              TARGET,
              { paths: [at("ex_1"), at("ex_2")] },
              BUTLER,
            ),
          ),
        ];
        const after = yield* treeLines(store);
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [at("ex_3")],
          name: "slug",
        });
        refusals.push(
          yield* surfaceRefused(
            store.mergeSurfaceNodes(
              TARGET,
              { paths: [at("{id}"), at("{slug}")] },
              BUTLER,
            ),
          ),
        );
        // The operator may put it back.
        const back = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [at("odd"), at("{id}")],
        });
        return {
          details: refusals.map((refusal) => refusal.detail),
          before,
          after,
          back,
        };
      }),
    );
    expect(read.details[0]).toContain("one value does not show a kind");
    expect(read.details[1]).toContain(
      `The operator took ${at("odd")} out of a template`,
    );
    expect(read.details[2]).toContain("there is nothing left to merge");
    expect(read.details[3]).toContain("only the operator makes two into one");
    expect(read.after).toEqual(read.before);
    expect(read.back).toBe(at("{id}"));
  });

  test("the places it is handed: siblings to compare, never one the operator took out, the fullest first; and whether any is newer than the last butler that finished", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const none = yield* store.mergePlaces(TARGET);
        yield* seeded(store, "ex_1", "ex_2", "join");
        yield* endpoint(store, "GET", "/api/users/alice");
        yield* endpoint(store, "GET", "/api/users/7");
        yield* endpoint(store, "GET", "/api/lone/only");
        const fresh = yield* store.mergePlaces(TARGET);
        yield* store.mergeSurfaceNodes(
          TARGET,
          { paths: [at("ex_1"), at("ex_2")] },
          BUTLER,
        );
        yield* store.splitSurfaceTemplate(TARGET, {
          path: at("{id}"),
          segments: ["ex_2"],
        });
        const round = (status: string, startedAt: number) =>
          Effect.gen(function* () {
            const id = `round-${status}`;
            yield* sql`INSERT INTO planner_rounds
                (id, goal_id, target_id, status, started_at, started_at_sequence, budget)
              VALUES (${id}, 'goal-1', ${TARGET}, 'concluded', 1, 0, 1)`;
            yield* sql`INSERT INTO round_stages
                (round_id, stage, kind, definition_id, brief, status, started_at)
              VALUES (${id}, 0, 'butler', 'butler', '', ${status}, ${startedAt})`;
          });
        yield* round("skipped", Date.now() + 60_000);
        const skipped = yield* store.mergePlaces(TARGET);
        yield* round("done", Date.now() + 60_000);
        return {
          none,
          fresh,
          skipped,
          seen: yield* store.mergePlaces(TARGET),
        };
      }),
    );
    const shown = (places: typeof read.fresh) =>
      places.places.map(
        (place) =>
          `${place.parent}: ${place.segments.join(",")} | ${place.templates.join(",")}`,
      );
    expect(read.none).toEqual({ places: [], unseen: false });
    expect(shown(read.fresh)).toEqual([
      `${HOST}/api: exchanges,lone,users | `,
      `${HOST}/api/exchanges: ex_1,ex_2,join | `,
      `${HOST}/api/users: alice | {id}`,
    ]);
    expect(shown(read.seen)).toEqual([
      `${HOST}/api: exchanges,lone,users | `,
      `${HOST}/api/exchanges: join | {id}`,
      `${HOST}/api/users: alice | {id}`,
    ]);
    expect([read.fresh.unseen, read.skipped.unseen, read.seen.unseen]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe("the operator splits segments out of a template", () => {
  test("a raw segment becomes its own literal node with the assets and observation rows recorded under it, operations declared below its endpoint go with it, the rest stays, and it stays literal for what is recorded later", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/orders/1");
        yield* endpoint(store, "GET", "/orders/2");
        yield* endpoint(store, "GET", "/orders/2024");
        yield* endpoint(store, "GET", "/orders/2024/lines/7");
        yield* endpoint(store, "POST", "/orders/1/graphql", {
          protocol: "graphql",
          key: "Query.lines",
        });
        const observed = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-orders",
            assets: [
              { url: `${BASE}/orders/1`, method: "GET", relation: "tested" },
              { url: `${BASE}/orders/2024`, method: "GET", relation: "tested" },
              {
                url: `${BASE}/orders/2024/graphql`,
                method: "POST",
                relation: "tested",
                operation: { protocol: "graphql", key: "Query.lines" },
              },
              {
                url: `${BASE}/orders/2024/graphql`,
                method: "POST",
                relation: "tested",
                operation: { protocol: "graphql", key: "Mutation.close" },
              },
            ],
          }),
        );
        const before = yield* treeLines(store);
        const split = yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/orders/{id}`,
          segments: ["2024", "2024"],
        });
        const after = yield* store.surfaceTree(TARGET);
        // Recorded later under the split segment: literal, and its own ids still template.
        yield* endpoint(store, "DELETE", "/orders/2024/lines/8");
        // Another id-like segment still goes to the template.
        yield* endpoint(store, "GET", "/orders/3");
        const later = yield* treeLines(store);
        const byId = new Map(
          (yield* store.surfaceTree(TARGET)).map((node) => [
            node.nodeId,
            node.path,
          ]),
        );
        const rows = yield* sql<{
          node_id: string;
        }>`SELECT node_id FROM observation_nodes ORDER BY position`;
        return {
          observed: observed.observationId,
          before,
          split,
          after,
          later,
          rows: rows.map((row) => byId.get(row.node_id)),
          events: yield* sql<{
            kind: string;
            payload: string;
          }>`SELECT kind, payload FROM events WHERE kind LIKE 'surface.%'`,
          rules: yield* sql<{
            segment: string;
          }>`SELECT segment FROM surface_segment_rules ORDER BY segment`,
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
        };
      }),
    );
    expect(read.before).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/orders [namespace] 0/0",
      "shop.test:8080/orders/{id} [namespace] 0/0",
      "GET shop.test:8080/orders/{id} [operation] 3/1",
      "shop.test:8080/orders/{id}/graphql [namespace] 0/0",
      "POST shop.test:8080/orders/{id}/graphql [transport] 2/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Mutation [namespace] 0/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Mutation.close [operation] 0/1",
      "POST shop.test:8080/orders/{id}/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Query.lines [operation] 0/1",
      "shop.test:8080/orders/{id}/lines [namespace] 0/0",
      "shop.test:8080/orders/{id}/lines/{id} [namespace] 0/0",
      "GET shop.test:8080/orders/{id}/lines/{id} [operation] 1/0",
    ]);
    expect(read.split).toEqual(["shop.test:8080/orders/2024"]);
    expect(lines(read.after)).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/orders [namespace] 0/0",
      "shop.test:8080/orders/2024 [namespace] 0/0",
      "GET shop.test:8080/orders/2024 [operation] 1/1",
      "shop.test:8080/orders/2024/graphql [namespace] 0/0",
      "POST shop.test:8080/orders/2024/graphql [transport] 1/0",
      "POST shop.test:8080/orders/2024/graphql graphql:Mutation [namespace] 0/0",
      "POST shop.test:8080/orders/2024/graphql graphql:Mutation.close [operation] 0/1",
      "POST shop.test:8080/orders/2024/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/orders/2024/graphql graphql:Query.lines [operation] 0/1",
      "shop.test:8080/orders/2024/lines [namespace] 0/0",
      "shop.test:8080/orders/2024/lines/{id} [namespace] 0/0",
      "GET shop.test:8080/orders/2024/lines/{id} [operation] 1/0",
      "shop.test:8080/orders/{id} [namespace] 0/0",
      "GET shop.test:8080/orders/{id} [operation] 2/1",
      "shop.test:8080/orders/{id}/graphql [namespace] 0/0",
      // The endpoint left under the template keeps every operation node, with nothing on
      // them now: `Query.lines` was declared on order 1 with record_asset, which leaves no
      // row, so bit cannot tell it from `Mutation.close`, which only order 2024's
      // observation named. A declared operation is not deleted for being empty.
      "POST shop.test:8080/orders/{id}/graphql [transport] 1/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Mutation [namespace] 0/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Mutation.close [operation] 0/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/orders/{id}/graphql graphql:Query.lines [operation] 0/0",
    ]);
    expect(
      read.after.find((node) => node.path === "shop.test:8080/orders/{id}")
        ?.members,
    ).toEqual([
      { segment: "1", assets: 2 },
      { segment: "2", assets: 1 },
    ]);
    // The observation's rows followed their assets: one stayed, three moved.
    expect(read.rows).toEqual([
      "GET shop.test:8080/orders/{id}",
      "GET shop.test:8080/orders/2024",
      "POST shop.test:8080/orders/2024/graphql graphql:Query.lines",
      "POST shop.test:8080/orders/2024/graphql graphql:Mutation.close",
    ]);
    expect(read.later).toContain(
      "DELETE shop.test:8080/orders/2024/lines/{id} [operation] 1/0",
    );
    expect(read.later).toContain(
      "GET shop.test:8080/orders/{id} [operation] 3/1",
    );
    expect(read.rules.map((rule) => rule.segment)).toEqual(["2024"]);
    expect(read.events).toHaveLength(1);
    expect(JSON.parse(read.events[0]?.payload ?? "{}")).toMatchObject({
      template: "shop.test:8080/orders/{id}",
      segments: ["2024"],
      into: ["shop.test:8080/orders/2024"],
    });
    expect(read.orphans).toEqual([]);
  });

  test("the operator's corrections below a split segment go with it: a segment split out lower down stays literal under the new node, and one merged into a template lower down stays in that template", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/t/1/lines/7");
        yield* endpoint(store, "GET", "/t/2/lines/7");
        yield* endpoint(store, "GET", "/t/2/lines/8");
        yield* endpoint(store, "GET", "/t/1/k/red");
        yield* endpoint(store, "GET", "/t/2/k/red");
        // Two corrections under the template /t/{id}: line 7 is its own thing, and the
        // word `red` is one of many colours.
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/t/{id}/lines/{id}`,
          segments: ["7"],
        });
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/t/{id}/k/red`],
          name: "colour",
        });
        // Then 2 is split out of /t/{id}: its subtree is a copy of what its assets hung on.
        const split = yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/t/{id}`,
          segments: ["2"],
        });
        const after = yield* treeLines(store);
        // Recorded later under /t/2: both corrections hold there too.
        yield* endpoint(store, "DELETE", "/t/2/lines/7");
        yield* endpoint(store, "DELETE", "/t/2/k/red");
        // And they still hold under the template, for another id.
        yield* endpoint(store, "DELETE", "/t/3/lines/7");
        yield* endpoint(store, "DELETE", "/t/3/k/red");
        return {
          split,
          after,
          later: yield* treeLines(store),
          rules: yield* sql<{
            parent: string;
            segment: string;
            node: string;
          }>`SELECT p.key AS parent, r.segment AS segment, n.key AS node
               FROM surface_segment_rules r
               JOIN surface_nodes p ON p.id = r.parent_id
               JOIN surface_nodes n ON n.id = r.node_id
              ORDER BY r.segment, r.created_at, r.rowid`,
        };
      }),
    );
    expect(read.split).toEqual(["shop.test:8080/t/2"]);
    expect(read.after).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/t [namespace] 0/0",
      "shop.test:8080/t/2 [namespace] 0/0",
      "shop.test:8080/t/2/k [namespace] 0/0",
      "shop.test:8080/t/2/k/{colour} [namespace] 0/0",
      "GET shop.test:8080/t/2/k/{colour} [operation] 1/0",
      "shop.test:8080/t/2/lines [namespace] 0/0",
      "shop.test:8080/t/2/lines/7 [namespace] 0/0",
      "GET shop.test:8080/t/2/lines/7 [operation] 1/0",
      "shop.test:8080/t/2/lines/{id} [namespace] 0/0",
      "GET shop.test:8080/t/2/lines/{id} [operation] 1/0",
      "shop.test:8080/t/{id} [namespace] 0/0",
      "shop.test:8080/t/{id}/k [namespace] 0/0",
      "shop.test:8080/t/{id}/k/{colour} [namespace] 0/0",
      "GET shop.test:8080/t/{id}/k/{colour} [operation] 1/0",
      "shop.test:8080/t/{id}/lines [namespace] 0/0",
      "shop.test:8080/t/{id}/lines/7 [namespace] 0/0",
      "GET shop.test:8080/t/{id}/lines/7 [operation] 1/0",
    ]);
    // Without the rules on the copies, `7` would read as an id and go to /t/2/lines/{id},
    // and `red` would be a literal node of its own beside {colour}.
    expect(read.later).toContain(
      "DELETE shop.test:8080/t/2/lines/7 [operation] 1/0",
    );
    expect(read.later).toContain(
      "DELETE shop.test:8080/t/2/k/{colour} [operation] 1/0",
    );
    expect(read.later).toContain(
      "DELETE shop.test:8080/t/{id}/lines/7 [operation] 1/0",
    );
    expect(read.later).toContain(
      "DELETE shop.test:8080/t/{id}/k/{colour} [operation] 1/0",
    );
    expect(read.later.some((line) => line.includes("/k/red"))).toBe(false);
    expect(
      read.later.filter((line) => line.includes("/t/2/lines/{id}")),
    ).toEqual([
      "shop.test:8080/t/2/lines/{id} [namespace] 0/0",
      "GET shop.test:8080/t/2/lines/{id} [operation] 1/0",
    ]);
    // Each correction is a rule under the template and a copy of it under /t/2.
    expect(read.rules).toEqual([
      { parent: "/t", segment: "2", node: "/2" },
      { parent: "/lines", segment: "7", node: "/7" },
      { parent: "/lines", segment: "7", node: "/7" },
      { parent: "/k", segment: "red", node: "/{colour}" },
      { parent: "/k", segment: "red", node: "/{colour}" },
    ]);
  });

  test("splitting every segment out leaves no template; a merge then a split gives the literals back; a split the tree cannot do is refused and changes nothing", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/users/alice");
        yield* endpoint(store, "GET", "/users/bob");
        const literal = yield* treeLines(store);
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
          name: "user",
        });
        const refusals = {
          unknownSegment: yield* surfaceRefused(
            store.splitSurfaceTemplate(TARGET, {
              path: `${HOST}/users/{user}`,
              segments: ["alice", "carol"],
            }),
          ),
          none: yield* surfaceRefused(
            store.splitSurfaceTemplate(TARGET, {
              path: `${HOST}/users/{user}`,
              segments: [],
            }),
          ),
          notTemplate: yield* surfaceRefused(
            store.splitSurfaceTemplate(TARGET, {
              path: `${HOST}/users`,
              segments: ["alice"],
            }),
          ),
          operation: yield* surfaceRefused(
            store.splitSurfaceTemplate(TARGET, {
              path: `GET ${HOST}/users/{user}`,
              segments: ["alice"],
            }),
          ),
          unknownPath: yield* surfaceRefused(
            store.splitSurfaceTemplate(TARGET, {
              path: `${HOST}/users/carol`,
              segments: ["alice"],
            }),
          ),
        };
        const merged = yield* treeLines(store);
        const split = yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/users/{user}`,
          segments: ["bob", "alice"],
        });
        return {
          literal,
          refusals,
          merged,
          split,
          after: yield* treeLines(store),
          nodes: yield* count(sql, "surface_nodes"),
          rules: yield* sql<{
            segment: string;
            key: string;
          }>`SELECT r.segment, n.key FROM surface_segment_rules r
               JOIN surface_nodes n ON n.id = r.node_id ORDER BY r.segment`,
        };
      }),
    );
    expect(read.merged).toEqual([
      "shop.test:8080 [host] 0/0",
      "shop.test:8080/users [namespace] 0/0",
      "shop.test:8080/users/{user} [namespace] 0/0",
      "GET shop.test:8080/users/{user} [operation] 2/0",
    ]);
    expect(read.refusals.unknownSegment.detail).toBe(
      "No asset under shop.test:8080/users/{user} has the segment 'carol'. Its segments: alice, bob. Nothing was changed.",
    );
    expect(read.refusals.none.detail).toContain(
      "A split names the raw segments to take out. Its segments: alice, bob.",
    );
    expect(read.refusals.notTemplate.detail).toContain(
      "shop.test:8080/users is not a template",
    );
    expect(read.refusals.operation.detail).toContain("is not a template");
    expect(read.refusals.unknownPath).toMatchObject({
      reason: "unknown_path",
      nearest: expect.arrayContaining(["shop.test:8080/users/{user}"]),
    });
    expect(read.split).toEqual([
      "shop.test:8080/users/bob",
      "shop.test:8080/users/alice",
    ]);
    // The template is gone with its last segment, and the tree is the literal one again.
    expect(read.after).toEqual(read.literal);
    expect(read.nodes).toBe(6);
    // Each segment is pinned to its literal node now.
    expect(read.rules).toEqual([
      { segment: "alice", key: "/alice" },
      { segment: "bob", key: "/bob" },
    ]);
  });
});

/* ── Surface tree ST2: intents name nodes, and the reads ─────────────────── */

/** Adds an intent under the seeded goal, naming `nodes` — or passing no list at all. */
const addIntent = (store: Store, intentId: string, nodes?: readonly string[]) =>
  store.addIntent(OPERATOR, {
    operationId: nextOperation(),
    goalId: "goal-1",
    intentId,
    question: `What does ${intentId} ask?`,
    anchorObservationIds: [],
    addressesDimension: null,
    ...(nodes === undefined ? {} : { nodes: [...nodes] }),
  });

describe("the nodes an intent names (surface tree ST2)", () => {
  test("an intent names at least one node, by path: each resolved, each once, an asset's raw path as its node; an unknown path refuses the whole intent with the nearest paths; none is refused with the hosts — and is the only list a target with no node yet takes", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // No node yet: nothing can be named, and the empty list is the one that is taken.
        const early = yield* refused(
          addIntent(store, "i-early", ["shop.test:8080"]),
        );
        const whole = yield* addIntent(store, "i-whole", []);
        yield* endpoint(store, "GET", "/api/orders/17");
        yield* endpoint(store, "POST", "/api/cart");
        const none = yield* refused(addIntent(store, "i-none", []));
        const unknown = yield* refused(
          addIntent(store, "i-unknown", [
            "shop.test:8080",
            "GET shop.test:8080/api/order",
          ]),
        );
        const made = yield* addIntent(store, "i-made", [
          "GET shop.test:8080/api/orders/17",
          "  shop.test:8080 ",
          "GET shop.test:8080/api/orders/{id}",
        ]);
        // A caller that passes no list (a fixture, a seeded run) is not checked.
        const unchecked = yield* addIntent(store, "i-fixture");
        const event = yield* sql<{ payload: string }>`
          SELECT payload FROM events
           WHERE kind = 'intent.added' AND payload LIKE '%i-made%'`;
        return {
          early,
          whole,
          none,
          unknown,
          made,
          unchecked,
          intents: (yield* sql<{
            id: string;
          }>`SELECT id FROM intents ORDER BY id`).map((row) => row.id),
          rows: yield* sql<{
            intent_id: string;
            position: number;
          }>`SELECT intent_id, position FROM intent_nodes ORDER BY intent_id, position`,
          paths: yield* store.intentNodePaths("i-made"),
          byGoal: [...(yield* store.intentNodesForGoal("goal-1"))],
          event: (JSON.parse(event[0]?.payload ?? "{}") as { nodes?: unknown })
            .nodes,
        };
      }),
    );
    expect(read.early.reason).toBe("invalid");
    expect(read.early.detail).toBe(
      "This target's tree has no node yet, so there is nothing to name: pass an empty list, nodes: []. Nodes appear when an asset or an observation is recorded. Nothing was added.",
    );
    expect(read.whole.nodes).toEqual([]);
    expect(read.none.detail).toBe(
      "An intent names at least one node of the surface tree, by its path. A host is a node too; this target's: shop.test:8080. Nothing was added.",
    );
    expect(read.unknown.reason).toBe("invalid");
    expect(read.unknown.detail).toContain(
      "No node has the path 'GET shop.test:8080/api/order'. The nearest that exist: ",
    );
    expect(read.unknown.detail).toContain("GET shop.test:8080/api/orders/{id}");
    expect(read.unknown.detail.endsWith(" Nothing was added.")).toBe(true);
    // In the order given, the raw path and the template being one node.
    expect(read.made.nodes).toEqual([
      "GET shop.test:8080/api/orders/{id}",
      "shop.test:8080",
    ]);
    expect(read.event).toEqual(read.made.nodes);
    expect("nodes" in read.unchecked).toBe(false);
    // The refused ones left nothing behind: no intent, no row.
    expect(read.intents).toEqual([
      "i-fixture",
      "i-made",
      "i-whole",
      "intent-1",
    ]);
    // The two made before the tree had a node were given its first host (the test below);
    // the fixture's, made after it without a list, names none.
    expect(read.rows).toEqual([
      { intent_id: "i-made", position: 0 },
      { intent_id: "i-made", position: 1 },
      { intent_id: "i-whole", position: 0 },
      { intent_id: "intent-1", position: 0 },
    ]);
    const named = [...(read.made.nodes ?? [])];
    expect(read.paths).toEqual(named);
    expect(read.byGoal).toEqual([
      ["i-made", named],
      ["i-whole", [HOST]],
      ["intent-1", [HOST]],
    ]);
  });

  test("an intent made while the tree was empty names the target's first host from the write that makes it: every nodeless intent of the target, in that transaction — and a host that appears later is given to none (ST2 review 1, M1)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* addIntent(store, "i-first", []);
        yield* addIntent(store, "i-second", []);
        const empty = yield* store.intentNodePaths("i-first");
        // A record that is refused writes no host, so it names nothing.
        const refusedRecord = yield* refused(
          store.recordAsset(CALLER, {
            operationId: nextOperation(),
            kind: "endpoint",
            url: `${BASE}/graphql`,
            method: "POST",
            note: "a key bit cannot read",
            operation: { protocol: "graphql", key: "not a coordinate" },
          }),
        );
        const stillEmpty = yield* store.intentNodePaths("i-first");
        // The first record of the target: its host becomes a node.
        yield* endpoint(store, "GET", "/api/orders/17");
        const first = {
          first: yield* store.intentNodePaths("i-first"),
          second: yield* store.intentNodePaths("i-second"),
          // The seeded intent named none either: it is one of the target's.
          seeded: yield* store.intentNodePaths("intent-1"),
        };
        // From here on a list is asked for; a caller that passes none is not checked, and
        // a second host is not handed to what such a caller left nodeless.
        const none = yield* refused(addIntent(store, "i-none", []));
        yield* addIntent(store, "i-fixture");
        yield* store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "endpoint",
          url: "http://admin.shop.test:9090/health",
          method: "GET",
          note: "a second host",
        });
        return {
          empty,
          refusedRecord: refusedRecord.reason,
          stillEmpty,
          first,
          none: none.reason,
          later: {
            first: yield* store.intentNodePaths("i-first"),
            fixture: yield* store.intentNodePaths("i-fixture"),
          },
          hosts: (yield* store.surfaceTree(TARGET))
            .filter((node) => node.level === "host")
            .map((node) => node.path),
          rows: yield* sql<{
            intent_id: string;
            position: number;
          }>`SELECT intent_id, position FROM intent_nodes ORDER BY intent_id, position`,
        };
      }),
    );
    expect(read.empty).toEqual([]);
    expect(read.refusedRecord).toBe("invalid");
    expect(read.stillEmpty).toEqual([]);
    expect(read.first).toEqual({
      first: [HOST],
      second: [HOST],
      seeded: [HOST],
    });
    expect(read.none).toBe("invalid");
    expect(read.hosts).toEqual(["admin.shop.test:9090", HOST]);
    expect(read.later).toEqual({ first: [HOST], fixture: [] });
    expect(read.rows).toEqual([
      { intent_id: "i-first", position: 0 },
      { intent_id: "i-second", position: 0 },
      { intent_id: "intent-1", position: 0 },
    ]);
  });

  test("the observation that makes the first node gives a nodeless intent the hosts it tested, not a login host it only used — whichever link came first; with no tested link, every host it made; and a host recorded later joins none (ST2 review 2, F1)", async () => {
    const SSO = "sso.test:80";
    const observe = (
      store: Store,
      assets: readonly {
        readonly url: string;
        readonly method: string;
        readonly relation: "tested" | "used";
      }[],
    ) =>
      store.recordObservation(
        CALLER,
        multiCaseInput({ operationId: nextOperation(), assets: [...assets] }),
      );
    const login = {
      url: "http://sso.test/login",
      method: "POST",
      relation: "used",
    } as const;
    const order = {
      url: `${BASE}/api/orders/7`,
      method: "GET",
      relation: "tested",
    } as const;
    const named = (
      store: Store,
      first: Parameters<typeof observe>[1],
      later?: Parameters<typeof observe>[1],
    ) =>
      Effect.gen(function* () {
        yield* addIntent(store, "i-empty", []);
        yield* observe(store, first);
        const after = {
          empty: yield* store.intentNodePaths("i-empty"),
          seeded: yield* store.intentNodePaths("intent-1"),
        };
        if (later === undefined) return { ...after, later: after.empty };
        yield* observe(store, later);
        return { ...after, later: yield* store.intentNodePaths("i-empty") };
      });

    // The login host is linked first and only used: the intents name the tested host.
    const usedFirst = await withSeeded((store) =>
      named(store, [login, order], [{ ...login, relation: "tested" }]),
    );
    expect(usedFirst.empty).toEqual([HOST]);
    expect(usedFirst.seeded).toEqual([HOST]);
    // What tests the login host afterwards is a later write: it joins no intent.
    expect(usedFirst.later).toEqual([HOST]);

    // The same two links the other way round: the same host.
    const testedFirst = await withSeeded((store) =>
      named(store, [order, login]),
    );
    expect(testedFirst.empty).toEqual([HOST]);

    // Two tested hosts: both, in the order they were sent.
    const bothTested = await withSeeded((store) =>
      named(store, [{ ...login, relation: "tested" }, order]),
    );
    expect(bothTested.empty).toEqual([SSO, HOST]);

    // Nothing tested: every host the write made, in the order it made them.
    const noneTested = await withSeeded((store) =>
      named(store, [login, { ...order, relation: "used" }]),
    );
    expect(noneTested.empty).toEqual([SSO, HOST]);
  });

  test("a settled intent is given the first host too: every status, and another goal's intents (ST2 review 2, N1)", async () => {
    const STATUSES = [
      "proposed",
      "open",
      "claimed",
      "completed_positive",
      "completed_negative",
      "completed_inconclusive",
      "closed_by_planner",
      "rejected",
    ];
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        for (const status of STATUSES) {
          yield* addIntent(store, `i-${status}`, []);
          yield* sql`UPDATE intents SET status = ${status} WHERE id = ${`i-${status}`}`;
        }
        const statuses = yield* sql<{
          status: string;
        }>`SELECT DISTINCT status FROM intents ORDER BY status`;
        // Another goal of the same target, with an intent of its own.
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-2",
          goal: "Carts are private.",
          intentId: "intent-2",
          question: "Can one shopper read another's cart?",
          attemptId: "attempt-2",
          workerId: "worker-2",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: null,
        });
        yield* endpoint(store, "GET", "/api/orders/17");
        const paths: Record<string, readonly string[]> = {};
        for (const status of STATUSES)
          paths[status] = yield* store.intentNodePaths(`i-${status}`);
        return {
          paths,
          statuses: statuses.map((row) => row.status),
          otherGoal: yield* store.intentNodePaths("intent-2"),
        };
      }),
    );
    expect(read.otherGoal).toEqual([HOST]);
    // Every status took hold: the column has no check this list fell foul of.
    expect(read.statuses).toEqual([...STATUSES].sort());
    expect(read.paths).toEqual(
      Object.fromEntries(STATUSES.map((status) => [status, [HOST]])),
    );
  });

  test("an intent follows its nodes through the operator's corrections: a merge moves it to the template, and a node emptied by a split hands its intents to its parent", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/api/orders/1");
        yield* endpoint(store, "GET", "/api/orders/2024");
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/api/orders/{id}`,
          segments: ["2024"],
        });
        yield* addIntent(store, "i-year", [
          `GET ${HOST}/api/orders/2024`,
          `${HOST}/api/orders/{id}`,
          `${HOST}/api/orders/2024`,
        ]);
        const split = yield* store.intentNodePaths("i-year");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/api/orders/2024`, `${HOST}/api/orders/{id}`],
          name: "order",
        });
        const merged = yield* store.intentNodePaths("i-year");
        // Every segment split out again: the template is gone.
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/api/orders/{order}`,
          segments: ["1", "2024"],
        });
        return {
          split,
          merged,
          emptied: yield* store.intentNodePaths("i-year"),
          tree: yield* treeLines(store),
        };
      }),
    );
    expect(read.split).toEqual([
      "GET shop.test:8080/api/orders/2024",
      "shop.test:8080/api/orders/{id}",
      "shop.test:8080/api/orders/2024",
    ]);
    // The literal and the template are one node now, so the intent names it once.
    expect(read.merged).toEqual([
      "GET shop.test:8080/api/orders/{order}",
      "shop.test:8080/api/orders/{order}",
    ]);
    expect(read.tree).not.toContain(
      "shop.test:8080/api/orders/{order} [namespace] 0/0",
    );
    // The template's operation went with the last order split out of it, and the intent
    // with it; the template itself is gone, and its intent is on what is left above.
    expect(read.emptied).toEqual([
      "GET shop.test:8080/api/orders/2024",
      "shop.test:8080/api/orders",
    ]);
  });

  test("an intent on an asset that turns out to be a gRPC method goes with the asset; one on a REST node that re-hanging empties goes to what is left above it", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get");
        yield* addIntent(store, "i-get", [
          `POST ${HOST}/acme.v1.Orders/Get`,
          `${HOST}/acme.v1.Orders`,
        ]);
        const before = yield* store.intentNodePaths("i-get");
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
        });
        return {
          before,
          after: yield* store.intentNodePaths("i-get"),
          tree: yield* treeLines(store),
        };
      }),
    );
    expect(read.before).toEqual([
      "POST shop.test:8080/acme.v1.Orders/Get",
      "shop.test:8080/acme.v1.Orders",
    ]);
    expect(read.after).toEqual([
      "shop.test:8080 grpc:/acme.v1.Orders/Get",
      "shop.test:8080",
    ]);
    // The old REST nodes are gone all the same: no intent row held them.
    expect(
      read.tree.filter((line) => line.includes("shop.test:8080/acme")),
    ).toEqual([]);
  });

  test("a gRPC declaration on one asset of a node that holds another: the intent keeps that node and gains the method's, and moves off it only when its last asset has left (ST2 review 1, L6)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get");
        yield* endpoint(store, "POST", "/acme.v1.Orders/List");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/acme.v1.Orders/Get`, `${HOST}/acme.v1.Orders/List`],
          name: "m",
        });
        yield* addIntent(store, "i-orders", [
          `POST ${HOST}/acme.v1.Orders/{m}`,
        ]);
        // One that names the method's node already gains nothing: one row, not two.
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
        });
        const one = yield* store.intentNodePaths("i-orders");
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
        });
        const again = yield* store.intentNodePaths("i-orders");
        const treeOne = yield* treeLines(store);
        yield* endpoint(store, "POST", "/acme.v1.Orders/List", {
          protocol: "grpc",
          key: "/acme.v1.Orders/List",
        });
        return {
          one,
          again,
          treeOne,
          both: yield* store.intentNodePaths("i-orders"),
          tree: yield* treeLines(store),
          positions: (yield* sql<{
            position: number;
          }>`SELECT position FROM intent_nodes WHERE intent_id = 'i-orders'
              ORDER BY position`).map((row) => row.position),
        };
      }),
    );
    // List is still a plain endpoint under the template: the intent is about it too.
    expect(read.one).toEqual([
      `POST ${HOST}/acme.v1.Orders/{m}`,
      `${HOST} grpc:/acme.v1.Orders/Get`,
    ]);
    expect(read.again).toEqual(read.one);
    expect(read.treeOne).toContain(
      `POST ${HOST}/acme.v1.Orders/{m} [operation] 1/0`,
    );
    // Its last asset left: the node is gone, and the intent is on the two methods.
    expect(read.both).toEqual([
      `${HOST} grpc:/acme.v1.Orders/List`,
      `${HOST} grpc:/acme.v1.Orders/Get`,
    ]);
    expect(read.positions).toEqual([0, 1]);
    expect(read.tree.filter((line) => line.includes(`${HOST}/acme`))).toEqual(
      [],
    );
  });

  test("a host an intent names is kept when it is emptied: the intent has no node above it to go to (ST2 review 1, L2)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get");
        yield* addIntent(store, "i-host", [HOST]);
        /*
         * No write of the store empties a host — an asset always hangs on it or under it —
         * so the state is made by hand: a second host that holds the endpoint's REST nodes
         * and the intent, and nothing else. Declaring the endpoint a gRPC method then
         * re-hangs its asset under the host its URL names, and prunes the old nodes up to
         * the host that was made here.
         */
        yield* sql`INSERT INTO surface_nodes
            (id, target_id, parent_id, level, key, protocol, inferred_template, created_at)
          VALUES ('nod_old_host', ${TARGET}, NULL, 'host', 'old.test:8080', NULL, 0, 1)`;
        yield* sql`UPDATE surface_nodes SET parent_id = 'nod_old_host'
                    WHERE key = '/acme.v1.Orders'`;
        yield* sql`UPDATE intent_nodes SET node_id = 'nod_old_host'
                    WHERE intent_id = 'i-host'`;
        const before = yield* treeLines(store);
        yield* endpoint(store, "POST", "/acme.v1.Orders/Get", {
          protocol: "grpc",
          key: "/acme.v1.Orders/Get",
        });
        return {
          before,
          named: yield* store.intentNodePaths("i-host"),
          tree: yield* treeLines(store),
        };
      }),
    );
    expect(read.before).toContain(
      "POST old.test:8080/acme.v1.Orders/Get [operation] 1/0",
    );
    // Its REST nodes are gone; the host they were under is not, and the intent is on it.
    expect(read.named).toEqual(["old.test:8080"]);
    expect(read.tree.filter((line) => line.startsWith("old.test"))).toEqual([
      "old.test:8080 [host] 0/0",
    ]);
    expect(read.tree).toContain(
      `${HOST} grpc:/acme.v1.Orders/Get [operation] 1/0`,
    );
  });
});

describe("what is recorded on a node, and the structure (surface tree ST2)", () => {
  const SECOND: AttemptCaller = {
    ...CALLER,
    callerScope: `${TARGET}/attempt-9`,
    intentId: "intent-9",
    attemptId: "attempt-9",
  };
  const observe = (
    store: Store,
    caller: AttemptCaller,
    assets: readonly {
      readonly path: string;
      readonly method?: string;
      readonly relation: "tested" | "used";
    }[],
  ) =>
    Effect.map(
      store.recordObservation(
        caller,
        multiCaseInput({
          operationId: nextOperation(),
          assets: assets.map((asset) => ({
            url: `${BASE}${asset.path}`,
            ...(asset.method === undefined ? {} : { method: asset.method }),
            relation: asset.relation,
          })),
        }),
      ),
      (recorded) => recorded.observationId,
    );
  /** Three observations of the seeded goal and one of another goal on the same order. */
  const recorded = (store: Store) =>
    Effect.gen(function* () {
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: "goal-9",
        goal: "Another goal on the same shop.",
        intentId: "intent-9",
        question: "The same orders, for another reason?",
        attemptId: "attempt-9",
        workerId: "worker-1",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-luna",
        modelOptions: null,
        harnessSessionId: null,
      });
      const host = yield* observe(store, CALLER, [
        { path: "/", relation: "tested" },
      ]);
      const first = yield* observe(store, CALLER, [
        { path: "/login", method: "POST", relation: "used" },
        { path: "/api/orders/1", method: "GET", relation: "tested" },
      ]);
      const second = yield* observe(store, CALLER, [
        { path: "/api/orders/2", method: "GET", relation: "tested" },
        { path: "/api/cart", method: "POST", relation: "tested" },
      ]);
      const other = yield* observe(store, SECOND, [
        { path: "/api/orders/1", method: "GET", relation: "tested" },
      ]);
      return { host, first, second, other };
    });
  const ORDERS = `GET ${HOST}/api/orders/{id}`;
  const ids = (read: {
    readonly rows: readonly { readonly observationId: string }[];
  }) => read.rows.map((row) => row.observationId);

  test("an observation recorded on a node and on a node under it is counted below that node too: on it 1, on or below it 1, strictly below it 1 (ST3a review 1, F1)", async () => {
    const counts = await withSeeded((store) =>
      Effect.gen(function* () {
        // One observation that tested the host itself and an operation under it.
        yield* observe(store, CALLER, [
          { path: "/", relation: "tested" },
          { path: "/api/orders/1", method: "GET", relation: "tested" },
        ]);
        return (yield* store.surfaceStructure("goal-1")).map(
          (node) =>
            `${node.path} ${String(node.observations)}/${String(node.observationsBelow)}/${String(node.observationsUnder)}`,
        );
      }),
    );
    // The difference of the first two is 0 on the host; one observation is below it.
    expect(counts).toEqual([
      `${HOST} 1/1/1`,
      `${HOST}/api 0/1/1`,
      `${HOST}/api/orders 0/1/1`,
      `${HOST}/api/orders/{id} 0/1/1`,
      `${ORDERS} 1/1/0`,
    ]);
  });

  test("a node read is what the goal recorded on that node alone, oldest first — what tested it, never what only passed through, never another goal's — and names the nodes under it that hold more; an ancestor read is what is on the ancestors themselves, nearest first, to the host or as far as asked", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        const made = yield* recorded(store);
        const on = (
          path: string,
          ancestors = false,
          depth?: number,
          goalId = "goal-1",
        ) => store.nodeObservations({ goalId, path, ancestors, depth });
        return {
          made,
          node: yield* on(ORDERS),
          // An asset's raw path reads the node it hangs on.
          raw: yield* on(`GET ${HOST}/api/orders/2`),
          api: yield* on(`${HOST}/api`),
          login: yield* on(`POST ${HOST}/login`),
          above: yield* on(ORDERS, true),
          parent: yield* on(ORDERS, true, 1),
          hostAbove: yield* on(HOST, true),
          theirs: yield* on(ORDERS, false, undefined, "goal-9"),
          unknown: yield* surfaceRefused(on(`${HOST}/api/order`)),
          noGoal: yield* surfaceRefused(
            on(ORDERS, false, undefined, "goal-nowhere"),
          ),
        };
      }),
    );
    const { made } = read;
    expect(read.node.node.path).toBe(ORDERS);
    expect(read.node.read.map((each) => each.path)).toEqual([ORDERS]);
    expect(ids(read.node)).toEqual([made.first, made.second]);
    expect(read.node.rows.map((row) => row.sequence)).toEqual(
      read.node.rows.map((row) => row.sequence).sort((a, b) => a - b),
    );
    expect(read.node.below).toEqual([]);
    expect(read.raw.node.path).toBe(ORDERS);
    // Nothing on /api itself; its two branches hold what there is.
    expect(ids(read.api)).toEqual([]);
    expect(read.api.below).toEqual([
      { path: `${HOST}/api/cart`, observations: 1 },
      { path: `${HOST}/api/orders`, observations: 2 },
    ]);
    // Only ever used.
    expect(ids(read.login)).toEqual([]);
    expect(read.above.read.map((each) => each.path)).toEqual([
      `${HOST}/api/orders/{id}`,
      `${HOST}/api/orders`,
      `${HOST}/api`,
      HOST,
    ]);
    // Of the four ancestors only the host has anything on it; the cart is a sibling's.
    expect(ids(read.above)).toEqual([made.host]);
    expect(read.above.below).toEqual([]);
    expect(read.parent.read.map((each) => each.path)).toEqual([
      `${HOST}/api/orders/{id}`,
    ]);
    expect(ids(read.parent)).toEqual([]);
    expect(read.hostAbove.read).toEqual([]);
    expect(ids(read.hostAbove)).toEqual([]);
    expect(ids(read.theirs)).toEqual([made.other]);
    expect(read.unknown.reason).toBe("unknown_path");
    expect(read.unknown.nearest.length).toBeGreaterThan(0);
    expect(read.noGoal.reason).toBe("invalid");
  });

  test("the structure is the whole tree as one goal sees it, parents before children: what the goal recorded on each node and on or below it, and how many of its unfinished intents name it, and it or a node below it; a path and a depth cut it, and a node keeps what it has below it", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* recorded(store);
        yield* addIntent(store, "i-orders", [ORDERS, HOST]);
        const line = (node: {
          readonly path: string;
          readonly depth: number;
          readonly observations: number;
          readonly observationsBelow: number;
          readonly intents: number;
          readonly intentsBelow: number;
        }) =>
          `${String(node.depth)} ${node.path} ${String(node.observations)}/${String(node.observationsBelow)} i${String(node.intents)}/${String(node.intentsBelow)}`;
        return {
          whole: (yield* store.surfaceStructure("goal-1")).map(line),
          under: (yield* store.surfaceStructure("goal-1")).map(
            (node) => `${node.path} ${String(node.observationsUnder)}`,
          ),
          theirs: (yield* store.surfaceStructure("goal-9"))
            .filter((node) => node.observationsBelow > 0 || node.intents > 0)
            .map(line),
          api: (yield* store.surfaceStructure("goal-1", {
            path: `${HOST}/api`,
            depth: 1,
          })).map(line),
          top: (yield* store.surfaceStructure("goal-1", { depth: 0 })).map(
            line,
          ),
          unknown: yield* surfaceRefused(
            store.surfaceStructure("goal-1", { path: `${HOST}/nowhere` }),
          ),
          noGoal: yield* store.surfaceStructure("goal-nowhere"),
        };
      }),
    );
    // The host is named by i-orders and by the seeded intent, which was made before the
    // tree had a node and so was given its first host (M1).
    expect(read.whole).toEqual([
      // Two intents name the host; one of them names the operation too, so every node
      // above it has one intent below it.
      `0 ${HOST} 1/3 i2/2`,
      `1 ${HOST}/api 0/2 i0/1`,
      `2 ${HOST}/api/cart 0/1 i0/0`,
      `3 POST ${HOST}/api/cart 1/1 i0/0`,
      `2 ${HOST}/api/orders 0/2 i0/1`,
      `3 ${HOST}/api/orders/{id} 0/2 i0/1`,
      `4 ${ORDERS} 2/2 i1/1`,
      `1 ${HOST}/login 0/0 i0/0`,
      `2 POST ${HOST}/login 0/0 i0/0`,
    ]);
    // What is recorded strictly below each node, each observation once.
    expect(read.under).toEqual([
      `${HOST} 2`,
      `${HOST}/api 2`,
      `${HOST}/api/cart 1`,
      `POST ${HOST}/api/cart 0`,
      `${HOST}/api/orders 2`,
      `${HOST}/api/orders/{id} 2`,
      `${ORDERS} 0`,
      `${HOST}/login 0`,
      `POST ${HOST}/login 0`,
    ]);
    // Another goal sees its own one observation and none of this goal's intents.
    expect(read.theirs).toEqual([
      `0 ${HOST} 0/1 i1/1`,
      `1 ${HOST}/api 0/1 i0/0`,
      `2 ${HOST}/api/orders 0/1 i0/0`,
      `3 ${HOST}/api/orders/{id} 0/1 i0/0`,
      `4 ${ORDERS} 1/1 i0/0`,
    ]);
    // The intent's own node is two levels below what depth 1 lists: /api/orders still
    // says it leads to one (ST2 review 2, F3).
    expect(read.api).toEqual([
      `1 ${HOST}/api 0/2 i0/1`,
      `2 ${HOST}/api/cart 0/1 i0/0`,
      `2 ${HOST}/api/orders 0/2 i0/1`,
    ]);
    expect(read.top).toEqual([`0 ${HOST} 1/3 i2/2`]);
    expect(read.unknown.reason).toBe("unknown_path");
    expect(read.noGoal).toEqual([]);
  });

  test("what the page counts: a positive once, at its main place — its placement, else the lowest node above everything it tested; one with neither on no row; a pending one counts, a dismissed or a negative one does not; one goal's own, the whole target's together (round graphids)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const made = yield* recorded(store);
        const at = (path: string) => ({
          url: `${BASE}${path}`,
          method: "GET",
          relation: "tested" as const,
        });
        const record = (input: Parameters<typeof multiCaseInput>[0]) =>
          Effect.map(
            store.recordObservation(
              CALLER,
              multiCaseInput({ operationId: nextOperation(), ...input }),
            ),
            (each) => each.observationId,
          );
        const placed = yield* record({
          assets: [at("/api/orders/3")],
          node: `${HOST}/api`,
          untestedDimensions: [
            { question: "And a guest?", about: `GET ${HOST}/api/orders/3` },
          ],
        });
        yield* record({ assets: [at("/api/orders/3")], outcome: "negative" });
        const used = yield* record({
          assets: [{ ...at("/api/orders/3"), relation: "used" }],
        });
        const checked = (observationId: string, status: string) => sql`
          INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
            operation_key, operation_id, caller_scope, harness_session_id,
            worker_id, request_hash, claim_key, tested_claim, result_line, input,
            requests, observation_id, status, cause, created_at, updated_at)
          VALUES (${`tri-${observationId}`}, ${TARGET}, 'intent-1', 'attempt-1',
            ${observationId}, 'op', 's', 'h', 'w', 'r', 'c', 'claim', 'line',
            '{}', '[]', ${observationId}, ${status},
            ${status === "pending" ? "timed_out" : null}, 1, 1)`;
        const pending = yield* record({ assets: [at("/api/orders/3")] });
        yield* checked(pending, "pending");
        yield* checked(
          yield* record({ assets: [at("/api/orders/3")] }),
          "dismissed",
        );
        yield* addIntent(store, "i-both", [ORDERS, HOST]);
        return {
          ids: { ...made, placed, used, pending },
          goal: yield* store.surfaceCounts(TARGET, "goal-1"),
          whole: yield* store.surfaceCounts(TARGET),
        };
      }),
    );
    const { ids: made } = read;
    expect(Object.fromEntries(read.goal.places)).toEqual({
      [made.host]: HOST,
      [made.first]: ORDERS,
      // It tested an order and the cart: the lowest node above both.
      [made.second]: `${HOST}/api`,
      [made.placed]: `${HOST}/api`,
      [made.pending]: ORDERS,
    });
    // The one that only used an order, and nothing else.
    expect(read.goal.unplacedPositives).toBe(1);
    const line = (from: typeof read.goal, path: string) => {
      const found = from.counts.find((each) => each.path === path);
      return found === undefined
        ? undefined
        : `${String(found.positives)}/${String(found.positivesBelow)} ${String(found.openQuestions)}/${String(found.openQuestionsBelow)} ${String(found.intents)}/${String(found.intentsBelow)}`;
    };
    // The new intent names both and is one in the host's total, beside the seeded one, which
    // was given the first host.
    expect(line(read.goal, HOST)).toBe("1/5 0/1 2/2");
    expect(line(read.goal, `${HOST}/api`)).toBe("2/4 0/1 0/1");
    expect(line(read.goal, ORDERS)).toBe("2/2 1/1 1/1");
    expect(line(read.goal, `POST ${HOST}/api/cart`)).toBe("0/0 0/0 0/0");
    // The other goal's positive on the order is in the whole target's.
    expect(line(read.whole, ORDERS)).toBe("3/3 1/1 1/1");
    expect(line(read.whole, HOST)).toBe("1/6 0/1 3/3");
  });
});

describe("twin templates and the sentence of a merge refusal (ST1 review 2, R2-2 and R2-5)", () => {
  test("two differently named templates that hold one raw segment are not merged under one parent: the merge is refused naming both, and goes through once the segment is split out of one", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        for (const path of [
          "/t/alice/o/draft",
          "/t/alice/o/sent",
          "/t/bob/o/draft",
          "/t/bob/o/paid",
        ])
          yield* endpoint(store, "GET", path);
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/t/alice/o/draft`, `${HOST}/t/alice/o/sent`],
          name: "state",
        });
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/t/bob/o/draft`, `${HOST}/t/bob/o/paid`],
          name: "status",
        });
        const before = {
          tree: yield* treeLines(store),
          rules: yield* count(sql, "surface_segment_rules"),
          events: yield* count(sql, "events"),
        };
        const refusal = yield* surfaceRefused(
          store.mergeSurfaceNodes(TARGET, {
            paths: [`${HOST}/t/alice`, `${HOST}/t/bob`],
            name: "user",
          }),
        );
        const after = {
          tree: yield* treeLines(store),
          rules: yield* count(sql, "surface_segment_rules"),
          events: yield* count(sql, "events"),
        };
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/t/bob/o/{status}`,
          segments: ["draft"],
        });
        // Now it is the first disagreement (a literal against a template), said as that.
        const literal = yield* surfaceRefused(
          store.mergeSurfaceNodes(TARGET, {
            paths: [`${HOST}/t/alice`, `${HOST}/t/bob`],
            name: "user",
          }),
        );
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/t/alice/o/{state}`,
          segments: ["draft"],
        });
        const merged = yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/t/alice`, `${HOST}/t/bob`],
          name: "user",
        });
        return {
          before,
          refusal,
          after,
          literal,
          merged,
          tree: yield* treeLines(store),
        };
      }),
    );
    expect(read.refusal.reason).toBe("invalid");
    expect(read.refusal.detail).toBe(
      "These disagree about the segment 'draft': it is inside the template shop.test:8080/t/alice/o/{state} and inside the template shop.test:8080/t/bob/o/{status}. Merged, it would be in both, and one of the two would stop taking it. Make them agree first — split 'draft' out of one of them — then merge again. Nothing was changed.",
    );
    expect(read.after).toEqual(read.before);
    expect(read.literal.detail).toBe(
      "These disagree about the segment 'draft': it is its own node at shop.test:8080/t/bob/o/draft and inside the template shop.test:8080/t/alice/o/{state}. Merged, it would be both. Make them agree first — split 'draft' out of shop.test:8080/t/alice/o/{state}, or merge shop.test:8080/t/bob/o/draft into the template beside it, shop.test:8080/t/bob/o/{status} — then merge again. Nothing was changed.",
    );
    expect(read.merged).toBe("shop.test:8080/t/{user}");
    expect(read.tree.filter((line) => line.includes("/o/"))).toEqual([
      "shop.test:8080/t/{user}/o/draft [namespace] 0/0",
      "GET shop.test:8080/t/{user}/o/draft [operation] 2/0",
      "shop.test:8080/t/{user}/o/{state} [namespace] 0/0",
      "GET shop.test:8080/t/{user}/o/{state} [operation] 1/0",
      "shop.test:8080/t/{user}/o/{status} [namespace] 0/0",
      "GET shop.test:8080/t/{user}/o/{status} [operation] 1/0",
    ]);
  });

  test("the literal-against-template refusal names a template beside the literal only when there is one: with none, the way out is to make the literal a template", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/v/alice/o/7");
        yield* endpoint(store, "GET", "/v/bob/o/7");
        // Alice's only order split out: no template is left beside it.
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/v/alice/o/{id}`,
          segments: ["7"],
        });
        return yield* surfaceRefused(
          store.mergeSurfaceNodes(TARGET, {
            paths: [`${HOST}/v/alice`, `${HOST}/v/bob`],
            name: "user",
          }),
        );
      }),
    );
    expect(read.detail).toBe(
      "These disagree about the segment '7': it is its own node at shop.test:8080/v/alice/o/7 and inside the template shop.test:8080/v/bob/o/{id}. Merged, it would be both. Make them agree first — split '7' out of shop.test:8080/v/bob/o/{id}, or merge shop.test:8080/v/alice/o/7 by itself, which makes it a template — then merge again. Nothing was changed.",
    );
  });
});

describe("members: what a request carried, as nodes (encv)", () => {
  test("a member's spelling: kind and name, a header's name in lower case, and a refusal that shows the grammar", () => {
    expect(memberKeyOf("Cookie:  session ")).toEqual({
      kind: "cookie",
      name: "session",
      key: "cookie: session",
    });
    expect(memberKeyOf("header: X-Tenant")).toMatchObject({
      key: "header: x-tenant",
    });
    expect(memberKeyOf("query: State")).toMatchObject({ key: "query: State" });
    expect(memberKeyOf("body: user.id")).toMatchObject({
      key: "body: user.id",
    });
    for (const bad of ["session", "form: a", "cookie:", "cookie: a\nb"]) {
      const refusal = memberKeyOf(bad);
      expect(isMemberRefusal(refusal)).toBe(true);
      if (isMemberRefusal(refusal)) expect(refusal.detail).toContain(bad);
    }
    expect(isMemberRefusal(memberKeyOf(`query: ${"a".repeat(201)}`))).toBe(
      true,
    );
    // A member is the last step of its path, after the parent's.
    expect(
      surfaceNodePath([
        { level: "host", protocol: null, key: HOST },
        { level: "member", protocol: "rest", key: "cookie: session" },
      ]),
    ).toBe("shop.test:8080 cookie: session");
    expect(
      surfaceNodePath([
        { level: "host", protocol: null, key: HOST },
        { level: "namespace", protocol: "rest", key: "/cart" },
        { level: "operation", protocol: "rest", key: "GET" },
        { level: "member", protocol: "rest", key: "query: ref" },
      ]),
    ).toBe("GET shop.test:8080/cart query: ref");
  });

  test("a cookie or header hangs under the host and any other member under the operation that carried it; one name is one node across observations; the observation is recorded on each; a question's about names a member or a node, and follows a merge", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const first = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-members",
            assets: [
              {
                url: `${BASE}/users/alice/cart?ref=abc`,
                method: "GET",
                relation: "tested",
                members: ["cookie: session", "query: ref", "Header: X-Trace"],
              },
              {
                url: `${BASE}/graphql`,
                method: "POST",
                relation: "used",
                operation: { protocol: "graphql", key: "Query.me" },
                members: ["body: variables.id"],
              },
              { url: BASE, relation: "used", members: ["cookie: session"] },
            ],
            untestedDimensions: [
              {
                question: "Is the session cookie signed?",
                about: "cookie: session",
              },
              "Was the cart ever read across accounts?",
              {
                question: "Does ref change the cart shown?",
                about: `GET ${HOST}/users/alice/cart`,
              },
            ],
          }),
        );
        const second = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-members-2",
            assets: [
              {
                url: `${BASE}/users/bob/cart`,
                method: "GET",
                relation: "tested",
                members: ["cookie: session", "query: ref"],
              },
            ],
            untestedDimensions: [
              { question: "Is ref an encoded id?", about: "query: ref" },
            ],
          }),
        );
        const before = yield* treeLines(store);
        const dimensionsBefore = yield* store.dimensionsForGoal("goal-1");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
          name: "user",
        });
        const after = yield* treeLines(store);
        const dimensionsAfter = yield* store.dimensionsForGoal("goal-1");
        const surface = yield* store.surfaceLinksForGoal("goal-1");
        return {
          first: first.observationId,
          second: second.observationId,
          before,
          after,
          dimensionsBefore: dimensionsBefore.map((each) => [
            each.text,
            each.about,
          ]),
          dimensionsAfter: dimensionsAfter.map((each) => [
            each.text,
            each.about,
          ]),
          operations: [...surface.operations.values()],
          memberRows: yield* sql<{ n: number }>`SELECT COUNT(*) AS n
              FROM observation_nodes JOIN surface_nodes ON surface_nodes.id = node_id
              WHERE surface_nodes.level = 'member'`,
        };
      }),
    );
    expect(read.before).toEqual([
      "shop.test:8080 [host] 1/1",
      "shop.test:8080 cookie: session [member] 0/2",
      "shop.test:8080 header: x-trace [member] 0/1",
      "shop.test:8080/graphql [namespace] 0/0",
      "POST shop.test:8080/graphql [transport] 1/0",
      "POST shop.test:8080/graphql graphql:Query [namespace] 0/0",
      "POST shop.test:8080/graphql graphql:Query.me [operation] 0/1",
      "POST shop.test:8080/graphql graphql:Query.me body: variables.id [member] 0/1",
      "shop.test:8080/users [namespace] 0/0",
      "shop.test:8080/users/alice [namespace] 0/0",
      "shop.test:8080/users/alice/cart [namespace] 0/0",
      "GET shop.test:8080/users/alice/cart [operation] 1/1",
      "GET shop.test:8080/users/alice/cart query: ref [member] 0/1",
      "shop.test:8080/users/bob [namespace] 0/0",
      "shop.test:8080/users/bob/cart [namespace] 0/0",
      "GET shop.test:8080/users/bob/cart [operation] 1/1",
      "GET shop.test:8080/users/bob/cart query: ref [member] 0/1",
    ]);
    expect(read.dimensionsBefore).toEqual([
      ["Is the session cookie signed?", "shop.test:8080 cookie: session"],
      ["Was the cart ever read across accounts?", undefined],
      [
        "Does ref change the cart shown?",
        "GET shop.test:8080/users/alice/cart",
      ],
      ["Is ref an encoded id?", "GET shop.test:8080/users/bob/cart query: ref"],
    ]);
    // The merge folds the two operations' members into one, and the questions follow.
    expect(read.after).toContain(
      "GET shop.test:8080/users/{user}/cart query: ref [member] 0/2",
    );
    expect(
      read.after.filter((line) => line.includes("query: ref")),
    ).toHaveLength(1);
    expect(read.dimensionsAfter).toEqual([
      ["Is the session cookie signed?", "shop.test:8080 cookie: session"],
      ["Was the cart ever read across accounts?", undefined],
      [
        "Does ref change the cart shown?",
        "GET shop.test:8080/users/{user}/cart",
      ],
      [
        "Is ref an encoded id?",
        "GET shop.test:8080/users/{user}/cart query: ref",
      ],
    ]);
    // A member is no operation the request declared: the flow shows only the GraphQL one.
    expect(read.operations).toEqual([["graphql:Query.me"]]);
    // One row per link that named a member: the first observation's cookie twice (the GET
    // tested it, the host entry only used it), then ref, the header and the body field;
    // the second's cookie and ref.
    expect(read.memberRows[0]?.n).toBe(7);
  });

  test("a split takes a segment's sightings to its own node; a member a question is about stays where the question is, though no sighting is left on it", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-split-ref",
            assets: [
              {
                url: `${BASE}/users/alice/cart?ref=abc`,
                method: "GET",
                relation: "tested",
                members: ["query: ref"],
              },
            ],
            untestedDimensions: [
              { question: "Is ref an encoded id?", about: "query: ref" },
            ],
          }),
        );
        yield* endpoint(store, "GET", "/users/bob/cart");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
          name: "user",
        });
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/users/{user}`,
          segments: ["alice"],
        });
        return {
          tree: (yield* treeLines(store)).filter((line) =>
            line.includes("query: ref"),
          ),
          about: (yield* store.dimensionsForGoal("goal-1")).map(
            (each) => each.about,
          ),
        };
      }),
    );
    expect(read.tree).toEqual([
      "GET shop.test:8080/users/alice/cart query: ref [member] 0/1",
      "GET shop.test:8080/users/{user}/cart query: ref [member] 0/0",
    ]);
    expect(read.about).toEqual([
      "GET shop.test:8080/users/{user}/cart query: ref",
    ]);
  });

  test("a member that does not read, one a host cannot carry, and an about that names nothing refuse the whole observation, naming why, and nothing is written", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const send = (
          operationId: string,
          overrides: Partial<Parameters<typeof multiCaseInput>[0]>,
        ) =>
          refused(
            store.recordObservation(
              CALLER,
              multiCaseInput({ operationId, ...overrides }),
            ),
          );
        const spelling = yield* send("obs-spelling", {
          assets: [
            {
              url: `${BASE}/a`,
              method: "GET",
              relation: "tested",
              members: ["session"],
            },
          ],
        });
        const onHost = yield* send("obs-host", {
          assets: [{ url: BASE, relation: "tested", members: ["query: ref"] }],
        });
        const about = yield* send("obs-about", {
          assets: [
            {
              url: `${BASE}/a`,
              method: "GET",
              relation: "tested",
              members: ["query: ref"],
            },
          ],
          untestedDimensions: [
            { question: "Is it signed?", about: "cookie: session" },
          ],
        });
        return {
          spelling,
          onHost,
          about,
          observations: yield* count(sql, "observations"),
          nodes: yield* count(sql, "surface_nodes"),
        };
      }),
    );
    expect(read.spelling.detail).toContain(
      "assets[0].members: 'session' is not a member",
    );
    expect(read.onHost.detail).toContain(
      "a host carries only cookies and headers",
    );
    expect(read.about.detail).toContain(
      "about 'cookie: session' names neither a member",
    );
    expect(read.about.detail).toContain("query: ref");
    expect(read).toMatchObject({ observations: 0, nodes: 0 });
  });
});

describe("a member a question is about is never pruned (fun, R1-L1)", () => {
  test("a member left holding only a question after a merge and a split stays when a constraint on it is retired, and the retire succeeds", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-split-ref-m10",
            assets: [
              {
                url: `${BASE}/users/alice/cart?ref=abc`,
                method: "GET",
                relation: "tested",
                members: ["query: ref"],
              },
            ],
            untestedDimensions: [
              { question: "Is ref an encoded id?", about: "query: ref" },
            ],
          }),
        );
        yield* endpoint(store, "GET", "/users/bob/cart");
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [`${HOST}/users/alice`, `${HOST}/users/bob`],
          name: "user",
        });
        yield* store.splitSurfaceTemplate(TARGET, {
          path: `${HOST}/users/{user}`,
          segments: ["alice"],
        });
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: `GET ${HOST}/users/{user}/cart query: ref`,
          kind: "policy",
          rule: "Do not fuzz ref.",
          why: null,
        });
        const retired = yield* Effect.result(
          store.retireConstraint(TARGET, rule.id),
        );
        return {
          retired: retired._tag,
          tree: (yield* treeLines(store)).filter((line) =>
            line.includes("query: ref"),
          ),
          about: (yield* store.dimensionsForGoal("goal-1")).map(
            (each) => each.about,
          ),
        };
      }),
    );
    expect(read.retired).toBe("Success");
    expect(read.tree).toEqual([
      "GET shop.test:8080/users/alice/cart query: ref [member] 0/1",
      "GET shop.test:8080/users/{user}/cart query: ref [member] 0/0",
    ]);
    expect(read.about).toEqual([
      "GET shop.test:8080/users/{user}/cart query: ref",
    ]);
  });
});

describe("a member the response returned is not one the request carried (fun, R1-L5)", () => {
  test("response body and response header are kinds of their own, spelled loosely, a response header under the host and a response body under the operation, beside a request body of the same name", async () => {
    expect(memberKeyOf("Response-Body: avatar")).toEqual({
      kind: "response body",
      name: "avatar",
      key: "response body: avatar",
    });
    expect(memberKeyOf("response_header: X-Request-Id")).toMatchObject({
      key: "response header: x-request-id",
    });
    const refusal = memberKeyOf("reply: avatar");
    expect(isMemberRefusal(refusal) ? refusal.detail : "").toContain(
      "response body: avatar",
    );
    const lines = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-response-members",
            assets: [
              {
                url: `${BASE}/api/me`,
                method: "GET",
                relation: "tested",
                members: [
                  "response body: avatar",
                  "body: avatar",
                  "response header: X-Request-Id",
                ],
              },
              {
                url: BASE,
                relation: "used",
                members: ["response header: x-request-id"],
              },
            ],
          }),
        );
        return (yield* treeLines(store)).filter((line) =>
          line.includes("[member]"),
        );
      }),
    );
    expect(lines).toEqual([
      "shop.test:8080 response header: x-request-id [member] 0/1",
      "GET shop.test:8080/api/me body: avatar [member] 0/1",
      "GET shop.test:8080/api/me response body: avatar [member] 0/1",
    ]);
  });
});

describe("the node each asset hangs on (round estate)", () => {
  test("an endpoint's asset names its operation node, by asset id", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-asset-nodes",
            assets: [
              {
                url: `${BASE}/api/me?ref=abc`,
                method: "GET",
                relation: "tested",
              },
            ],
          }),
        );
        const assets = yield* store.assetsWithScope(TARGET);
        const nodes = yield* store.assetNodes(TARGET);
        const paths = new Map(
          (yield* store.surfaceTree(TARGET)).map((node) => [
            node.nodeId,
            node.path,
          ]),
        );
        return assets.map(
          (entry) =>
            `${entry.asset.identity} on ${paths.get(nodes.get(entry.asset.id) ?? "") ?? "no node"}`,
        );
      }),
    );
    expect(read).toContain(`GET ${BASE}/api/me on GET shop.test:8080/api/me`);
    expect(read.filter((line) => line.endsWith("no node"))).toEqual([]);
  });
});

describe("a member with only questions on it (fun, R1-n1)", () => {
  test("a member noticed on a used entry has its question counted in the goal's structure, with no observation on it", async () => {
    const line = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-used-member-question",
            assets: [
              { url: `${BASE}/api/me`, method: "GET", relation: "tested" },
              {
                url: `${BASE}/login`,
                method: "POST",
                relation: "used",
                members: ["cookie: session"],
              },
            ],
            untestedDimensions: [
              { question: "Is session signed?", about: "cookie: session" },
            ],
          }),
        );
        return (yield* store.surfaceStructure("goal-1")).find(
          (node) => node.path === `${HOST} cookie: session`,
        );
      }),
    );
    expect(line).toMatchObject({
      level: "member",
      observations: 0,
      observationsBelow: 0,
      questions: 1,
      openQuestions: 1,
    });
  });

  test("a question a later observation answered with evidence is counted, and no longer open, in the structure (fun fix 1, n2)", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        const raiser = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-n2-raiser",
            assets: [
              {
                url: `${BASE}/api/me`,
                method: "GET",
                relation: "tested",
                members: ["cookie: session"],
              },
            ],
            untestedDimensions: [
              { question: "Is session signed?", about: "cookie: session" },
              { question: "Does session expire?", about: "cookie: session" },
            ],
          }),
        );
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-n2-answer",
            addressesDimensions: [dimensionAddress(raiser.observationId, 0)],
          }),
        );
        // Inconclusive leaves it open.
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "obs-n2-inconclusive",
            outcome: "inconclusive",
            addressesDimensions: [dimensionAddress(raiser.observationId, 1)],
          }),
        );
        const node = (yield* store.surfaceStructure("goal-1")).find(
          (each) => each.path === `${HOST} cookie: session`,
        );
        return `${String(node?.questions)}/${String(node?.openQuestions)}`;
      }),
    );
    expect(read).toBe("2/1");
  });
});
