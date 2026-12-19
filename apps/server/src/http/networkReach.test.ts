/**
 * Who reaches what when `BIT_HOST` puts the listener on the network (round "lan").
 *
 * Checked on the real listener, with a peer address the test chooses (`peerAddress`, tests
 * only — a test cannot send from a LAN address), and with **two listeners**: `127.0.0.2`
 * stands in for the exposed address beside loopback, and binding it exposes nothing. The
 * requests are written to the socket byte for byte, since `fetch` would normalise the very
 * spellings under test (`%2e%2e`, `//`) before they left the client.
 *
 * What is asserted is what a LAN peer gets: the MCP routes refused before they run, by any
 * method and any spelling the router would still match (lan review M1); a route added later
 * refused with no guard of its own, under `/api` or outside it (L5); the browser's routes,
 * the web app and health served.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ControlPlaneEndpoint } from "./controlPlane";
import { LISTENING_PATH, parseListening } from "./listening";
import { isLoopbackAddress, peerOf } from "./networkReach";
import { webAppRoutes } from "./webApp";
import { McpCredentials } from "../mcp/credentials";
import {
  BUTLER_MCP_PATH,
  CHALLENGER_MCP_PATH,
  GOAL_MCP_PATH,
  IMPORTER_MCP_PATH,
  MCP_PATH,
  McpCallCounter,
  PLANNER_MCP_PATH,
  REVIEWER_MCP_PATH,
  TRIAGER_MCP_PATH,
} from "../mcp/server";
import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";

const AGENT_PATHS = [
  MCP_PATH,
  PLANNER_MCP_PATH,
  GOAL_MCP_PATH,
  CHALLENGER_MCP_PATH,
  BUTLER_MCP_PATH,
  IMPORTER_MCP_PATH,
  TRIAGER_MCP_PATH,
  REVIEWER_MCP_PATH,
];

const METHODS = ["GET", "HEAD", "POST", "DELETE", "PUT", "PATCH", "OPTIONS"];

describe("which peers are loopback", () => {
  test("127/8 and ::1, plain or IPv4-mapped; anything else, and no address, is not", () => {
    for (const address of [
      "127.0.0.1",
      "127.8.9.10",
      "::1",
      "::ffff:127.0.0.1",
    ])
      expect(isLoopbackAddress(address)).toBe(true);
    for (const address of [
      "192.168.1.20",
      "::ffff:192.168.1.20",
      "10.0.0.1",
      "fe80::1",
      "0.0.0.0",
      "1127.0.0.1",
      undefined,
    ])
      expect(isLoopbackAddress(address)).toBe(false);
  });
});

const directory = mkdtempSync(join(tmpdir(), "bit-network-reach-"));
const build = join(directory, "build");
const INDEX = "<!doctype html><title>bit</title><div id=app-shell></div>";
mkdirSync(join(build, "_app", "immutable"), { recursive: true });
writeFileSync(join(build, "index.html"), INDEX);
writeFileSync(
  join(build, "_app", "immutable", "a.js"),
  "export const a = 1;\n",
);

class TestCredential extends Context.Service<
  TestCredential,
  { readonly token: Redacted.Redacted<string> }
>()("bit/http/NetworkReachCredential") {
  static readonly layer = Layer.effect(
    TestCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({
        _tag: "attempt",
        targetId: "t",
        intentId: "i",
        attemptId: "a",
        workerId: "w",
        harnessSessionId: "ses_nr",
        attemptFence: 0,
      }),
    ),
  );
}

/**
 * Routes added the way a later harness hook would be — through `extraRoutes`, with no
 * guard of their own: a write and a read under `/api`, and a read outside it.
 */
const laterRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add(
      "POST",
      "/api/v1/someday/hook",
      Effect.succeed(HttpServerResponse.text("hook ran")),
    );
    yield* router.add(
      "GET",
      "/api/v1/someday/read",
      Effect.succeed(HttpServerResponse.text("read ran")),
    );
    yield* router.add(
      "GET",
      "/hooks/agent",
      Effect.succeed(HttpServerResponse.text("hook agent ran")),
    );
  }),
);

/**
 * What the browser gets, as `main.ts` passes it in `networkRoutes`: the web app, and a
 * stand-in browser route that echoes the peer a handler sees (`browserApi.test.ts` checks
 * the real browser API).
 */
const browserRoutes = Layer.mergeAll(
  webAppRoutes(build),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        "/api/v1/peer-echo",
        Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
          HttpServerResponse.text(peerOf(request.source as Request) ?? "none"),
        ),
      );
    }),
  ),
);

const PEER_HEADER = "x-test-peer";

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    TestCredential.layer,
    ControlPlaneEndpoint.layer({
      // 127.0.0.2 stands in for a LAN address: a second listener, exposing nothing.
      host: "127.0.0.2",
      extraRoutes: laterRoutes,
      networkRoutes: browserRoutes,
      peerAddress: (request) => {
        const peer = request.headers.get(PEER_HEADER);
        if (peer === "none") return undefined;
        return peer ?? "127.0.0.1";
      },
    }),
  ).pipe(
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provide(
      TargetStores.ofStore("t").pipe(
        Layer.provide(ObservationStore.layer(join(directory, "nr.sqlite"))),
      ),
    ),
  ),
);

let port = 0;
let token = "";
const LISTENERS = ["127.0.0.1", "127.0.0.2"];
const LAN = "192.168.1.77";

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      port = (yield* ControlPlaneEndpoint).port;
      token = Redacted.value((yield* TestCredential).token);
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

const calls = () =>
  runtime.runPromise(
    Effect.flatMap(ControlPlaneEndpoint, (endpoint) => endpoint.callCount),
  );

interface Answer {
  readonly status: number;
  readonly body: string;
  /** Whether it is the web app's page or file (`webApp.ts` marks those `cache-control`). */
  readonly page: boolean;
}

/** One request written to the socket exactly as given, and the answer read to its close. */
const raw = (
  listener: string,
  method: string,
  target: string,
  headers: Record<string, string> = {},
  body = "",
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, listener, () => {
      const lines = [
        `${method} ${target} HTTP/1.1`,
        `Host: ${listener}:${String(port)}`,
        "Connection: close",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        ...(body === "" ? [] : [`Content-Length: ${String(body.length)}`]),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n${body}`);
    });
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/u.exec(received)?.[1] ?? 0);
      const split = received.indexOf("\r\n\r\n");
      const head = split === -1 ? received : received.slice(0, split);
      resolve({
        status,
        body: split === -1 ? "" : received.slice(split + 4),
        page: /\r\ncache-control: *no-cache\r?$/imu.test(head),
      });
    });
  });

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": "tools/list",
};
const TOOLS_LIST = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
});

/**
 * Every way of writing `path` that a router decoding and folding it might still match:
 * the encoded first segment the review found, other encoded letters, mixed case, double
 * encoding, encoded slashes and dots, doubled and trailing slashes, a `;`.
 */
const spellings = (path: string): readonly string[] => {
  const rest = path.slice("/api".length);
  return [
    path,
    `/%61pi${rest}`,
    `/%41PI${rest.toUpperCase()}`,
    `/a%70i${rest}`,
    `/%61%70%69${rest}`,
    `/%2561pi${rest}`,
    `/api${rest.replace(/\//gu, "%2F")}`,
    `/api${rest.replace(/\//gu, "%2f")}`,
    `/x/%2e%2e${path}`,
    `/x/%2E%2E${path}`,
    `/x/..${path}`,
    `/x/.%2e${path}`,
    `${path.slice(0, -1)}%${path.charCodeAt(path.length - 1).toString(16)}`,
    `${path}/`,
    `/${path}`,
    path.replace(/\//gu, "//"),
    path.toUpperCase(),
    `${path};x`,
    `${path}%3B`,
    `${path}?x=1`,
    `http://127.0.0.1:1${path}`,
  ];
};

/** What a LAN peer may get back for a path it must not reach: nothing, or the page. */
const refusedOrPage = (answer: Answer): boolean =>
  (answer.status === 404 && answer.body === "") ||
  (answer.status === 200 && answer.page) ||
  answer.status === 400;

/** Whether an answer is one of the later routes' own: a `HEAD` has no body to say so. */
const ranLater = (answer: Answer): boolean =>
  answer.body.includes("ran") || (answer.status === 200 && !answer.page);

describe("the listener, with a peer on the network", () => {
  test("no MCP route answers, by any method or spelling, on either listener, even with a good bearer (lan review M1)", async () => {
    const before = await calls();
    const reached: string[] = [];
    for (const listener of LISTENERS) {
      for (const path of AGENT_PATHS) {
        for (const target of spellings(path)) {
          for (const method of METHODS) {
            const withBearer = await raw(
              listener,
              method,
              target,
              {
                ...MCP_HEADERS,
                authorization: `Bearer ${token}`,
                [PEER_HEADER]: LAN,
              },
              method === "POST" ? TOOLS_LIST : "",
            );
            const without = await raw(listener, method, target, {
              [PEER_HEADER]: LAN,
            });
            for (const answer of [withBearer, without]) {
              if (!refusedOrPage(answer))
                reached.push(
                  `${listener} ${method} ${target} → ${String(answer.status)}`,
                );
            }
          }
        }
      }
    }
    expect(reached).toEqual([]);
    // Nothing reached the MCP layer, which counts every authenticated request…
    expect(await calls()).toBe(before);
    // …as a loopback peer's request through the same spelling shows.
    const local = await raw(
      "127.0.0.1",
      "POST",
      `/%61pi${MCP_PATH.slice(4)}`,
      { ...MCP_HEADERS, authorization: `Bearer ${token}` },
      TOOLS_LIST,
    );
    expect(local.status).toBe(200);
    expect(await calls()).toBe(before + 1);
  });

  test("a peer the listener saw no address for is not loopback (lan review R6)", async () => {
    const unknown = await raw("127.0.0.1", "GET", MCP_PATH, {
      [PEER_HEADER]: "none",
    });
    expect(unknown.status).toBe(404);
    const hook = await raw("127.0.0.1", "POST", "/api/v1/someday/hook", {
      [PEER_HEADER]: "none",
    });
    expect(hook.status).toBe(404);
  });

  test("a route added later without a guard is refused to the network by default, under /api or outside it (lan review M1, L5)", async () => {
    const reached: string[] = [];
    for (const listener of LISTENERS) {
      const routes: ReadonlyArray<readonly [string, string]> = [
        ["POST", "/api/v1/someday/hook"],
        ["GET", "/api/v1/someday/read"],
        ["HEAD", "/api/v1/someday/read"],
        ["GET", "/hooks/agent"],
        ["HEAD", "/hooks/agent"],
      ];
      for (const [method, path] of routes) {
        const targets = path.startsWith("/api")
          ? spellings(path)
          : [
              path,
              "/HOOKS/AGENT",
              "/hooks/agent/",
              "/%68ooks/agent",
              "//hooks//agent",
            ];
        for (const target of targets) {
          const lan = await raw(listener, method, target, {
            [PEER_HEADER]: LAN,
          });
          if (ranLater(lan)) reached.push(`${listener} ${method} ${target}`);
        }
      }
    }
    expect(reached).toEqual([]);
    // On loopback each one runs.
    expect((await raw("127.0.0.1", "POST", "/api/v1/someday/hook")).body).toBe(
      "hook ran",
    );
    expect((await raw("127.0.0.1", "GET", "/%61pi/v1/someday/read")).body).toBe(
      "read ran",
    );
    expect((await raw("127.0.0.2", "GET", "/hooks/agent")).body).toBe(
      "hook agent ran",
    );
  });

  test("the web app, its client routes and its assets answer the network; health does", async () => {
    for (const listener of LISTENERS) {
      for (const path of ["/", "/t/alpha", "/t/alpha/goals/g1/chat"]) {
        const page = await raw(listener, "GET", path, { [PEER_HEADER]: LAN });
        expect({ path, status: page.status, body: page.body }).toEqual({
          path,
          status: 200,
          body: INDEX,
        });
      }
      const asset = await raw(listener, "GET", "/_app/immutable/a.js", {
        [PEER_HEADER]: LAN,
      });
      expect(asset.status).toBe(200);
      const health = await raw(listener, "GET", "/api/v1/health", {
        [PEER_HEADER]: LAN,
      });
      expect(health.status).toBe(200);
      const head = await raw(listener, "HEAD", "/api/v1/health", {
        [PEER_HEADER]: LAN,
      });
      expect(head.status).toBe(200);
      // The web app takes no write from the network.
      const write = await raw(listener, "POST", "/t/alpha", {
        [PEER_HEADER]: LAN,
      });
      expect(write.status).toBe(404);
    }
  });

  test("a handler sees the peer the listener saw", async () => {
    const lan = await raw("127.0.0.2", "GET", "/api/v1/peer-echo", {
      [PEER_HEADER]: LAN,
    });
    expect(lan.body).toBe(LAN);
    const local = await raw("127.0.0.1", "GET", "/api/v1/peer-echo");
    expect(local.body).toBe("127.0.0.1");
  });
});

describe("where it listens", () => {
  const listening = (host: string | undefined) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            ControlPlaneEndpoint.layer({ host }).pipe(
              Layer.provide(McpCredentials.layer),
              Layer.provide(McpCallCounter.layer),
              Layer.provide(
                TargetStores.ofStore("t").pipe(
                  Layer.provide(
                    ObservationStore.layer(join(directory, "nr.sqlite")),
                  ),
                ),
              ),
            ),
          );
          const endpoint = Context.get(context, ControlPlaneEndpoint);
          const health = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${String(endpoint.port)}/api/v1/health`),
          );
          const exposed =
            host === undefined || host === "0.0.0.0" || host === "::"
              ? undefined
              : (yield* Effect.promise(() =>
                  fetch(
                    `http://${host}:${String(endpoint.port)}/api/v1/health`,
                  ),
                )).status;
          return {
            hosts: endpoint.hosts,
            origin: endpoint.origin,
            loopback: health.status,
            exposed,
          };
        }),
      ),
    );

  test("unset, loopback only", async () => {
    const seen = await listening(undefined);
    expect(seen.hosts).toEqual(["127.0.0.1"]);
    expect(seen.loopback).toBe(200);
  });

  test("every interface is one listener, and the agents' origin stays loopback", async () => {
    const seen = await listening("0.0.0.0");
    expect(seen.hosts).toEqual(["0.0.0.0"]);
    expect(seen.origin).toStartWith("http://127.0.0.1:");
    expect(seen.loopback).toBe(200);
  });

  test("another address is listened on beside loopback, on the same port", async () => {
    const seen = await listening("127.0.0.2");
    expect(seen.hosts).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect(seen.loopback).toBe(200);
    expect(seen.exposed).toBe(200);
  });
});

describe("an exposed address bit cannot bind (lan review L3, L4)", () => {
  const endpointOver = (
    options: Parameters<typeof ControlPlaneEndpoint.layer>[0],
  ) =>
    ControlPlaneEndpoint.layer(options).pipe(
      Layer.provide(McpCredentials.layer),
      Layer.provide(McpCallCounter.layer),
      Layer.provide(
        TargetStores.ofStore("t").pipe(
          Layer.provide(ObservationStore.layer(join(directory, "nr.sqlite"))),
        ),
      ),
    );

  test("missing at start: loopback is served anyway, and the address is said in one sentence", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            // TEST-NET-1: never an address of this machine.
            endpointOver({ host: "192.0.2.7" }),
          );
          const endpoint = Context.get(context, ControlPlaneEndpoint);
          const base = `http://127.0.0.1:${String(endpoint.port)}`;
          const health = yield* Effect.promise(() =>
            fetch(`${base}/api/v1/health`),
          );
          // An agent's route still answers over loopback (401: its bearer check ran).
          const mcp = yield* Effect.promise(() =>
            fetch(`${base}${MCP_PATH}`, { method: "POST" }),
          );
          const answer = yield* Effect.promise(() =>
            fetch(`${base}${LISTENING_PATH}`).then((response) =>
              response.json(),
            ),
          );
          return {
            hosts: endpoint.hosts,
            health: health.status,
            mcp: mcp.status,
            listening: parseListening(answer),
            handle: yield* endpoint.listening,
          };
        }),
      ),
    );
    expect(seen.hosts).toEqual(["127.0.0.1"]);
    expect(seen.health).toBe(200);
    expect(seen.mcp).toBe(401);
    expect(seen.listening).toEqual(seen.handle);
    expect(seen.listening?.bound).toEqual(["127.0.0.1"]);
    expect(seen.listening?.configured).toBe("192.0.2.7");
    expect(seen.listening?.missing?.reason).toBe("not-on-this-machine");
    expect(seen.listening?.missing?.sentence).toBe(
      `BIT_HOST=192.0.2.7 is not an address of this machine right now, so bit listens on loopback only (127.0.0.1:${String(seen.listening?.port)}): agents and this machine's browser keep working, and bit tries 192.0.2.7 again every 30 s.`,
    );
  });

  test("held at start, then free: bound on the next try, without a restart", async () => {
    const holder = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("someone else"),
    });
    const port = holder.port ?? 0;
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            endpointOver({ host: "127.0.0.2", port, rebindIntervalMs: 50 }),
          );
          const endpoint = Context.get(context, ControlPlaneEndpoint);
          const before = yield* endpoint.listening;
          yield* Effect.promise(() => holder.stop(true));
          yield* Effect.sleep("400 millis");
          const after = yield* endpoint.listening;
          const exposed = yield* Effect.promise(() =>
            fetch(`http://127.0.0.2:${String(port)}/api/v1/health`),
          );
          return { before, after, exposed: exposed.status };
        }),
      ),
    );
    expect(seen.before.bound).toEqual(["127.0.0.1"]);
    expect(seen.before.missing?.reason).toBe("in-use");
    expect(seen.after.bound).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect(seen.after.missing).toBeNull();
    expect(seen.exposed).toBe(200);
  });

  test("what is bound answers loopback only: the network learns no address from it", async () => {
    const lan = await raw("127.0.0.2", "GET", LISTENING_PATH, {
      [PEER_HEADER]: LAN,
    });
    expect(lan.status).toBe(404);
    const local = await raw("127.0.0.1", "GET", LISTENING_PATH);
    expect(local.status).toBe(200);
    expect(parseListening(JSON.parse(local.body))?.bound).toEqual([
      "127.0.0.1",
      "127.0.0.2",
    ]);
  });
});
