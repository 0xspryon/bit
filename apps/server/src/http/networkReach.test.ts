/**
 * Who reaches what when `BIT_HOST` puts the listener on the network (round "lan").
 *
 * The pure rule (`reachableFromNetwork`) is checked over every path the server has; the
 * listener is then checked with a peer address the test chooses (`peerAddress`, tests
 * only — a test cannot send from a LAN address), so what is asserted is what the real
 * `fetch` does with a LAN peer: the MCP route refused before it runs, a route added later
 * refused with no guard of its own, the browser's routes and health served.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BitApi } from "@bit/contracts";
import { Context, Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ControlPlaneEndpoint } from "./controlPlane";
import {
  isLoopbackAddress,
  peerOf,
  reachableFromNetwork,
} from "./networkReach";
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

describe("what a network peer may ask for", () => {
  test("no agent route, by any method or spelling", () => {
    for (const path of AGENT_PATHS) {
      for (const method of ["GET", "POST", "DELETE", "HEAD"]) {
        expect({
          path,
          method,
          ok: reachableFromNetwork(method, path),
        }).toEqual({
          path,
          method,
          ok: false,
        });
      }
      expect(reachableFromNetwork("GET", `${path}/`)).toBe(false);
      expect(reachableFromNetwork("GET", path.toUpperCase())).toBe(false);
      expect(
        reachableFromNetwork("POST", `http://192.168.1.2:9292${path}`),
      ).toBe(false);
    }
  });

  test("a path that names a browser route only after normalising is refused", () => {
    expect(reachableFromNetwork("GET", "/api/v1/mcp/../targets")).toBe(false);
    expect(reachableFromNetwork("GET", "/api/v1/targets/../mcp")).toBe(false);
    expect(reachableFromNetwork("GET", "/x/../api/v1/mcp")).toBe(false);
  });

  test("every endpoint the browser contract declares, health, and the web app", () => {
    for (const group of Object.values(BitApi.groups)) {
      for (const endpoint of Object.values(group.endpoints)) {
        const path = endpoint.path.replace(/:[A-Za-z]+/gu, "x1");
        expect({
          path,
          ok: reachableFromNetwork(endpoint.method, path),
        }).toEqual({
          path,
          ok: true,
        });
      }
    }
    expect(reachableFromNetwork("GET", "/api/v1/health")).toBe(true);
    for (const path of [
      "/",
      "/t/alpha",
      "/_app/immutable/x.js",
      "/favicon.png",
    ])
      expect(reachableFromNetwork("GET", path)).toBe(true);
    // The web app is read-only: nothing outside /api takes a write from the network.
    expect(reachableFromNetwork("POST", "/t/alpha")).toBe(false);
    // The browser contract's method is part of the match.
    expect(reachableFromNetwork("DELETE", "/api/v1/targets")).toBe(false);
  });
});

const directory = mkdtempSync(join(tmpdir(), "bit-network-reach-"));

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
 * A route added the way a later harness hook would be — on the router, under `/api`, with
 * no guard of its own — and one that echoes the peer a handler sees.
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
      "/peer-echo",
      Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
        HttpServerResponse.text(peerOf(request.source as Request) ?? "none"),
      ),
    );
  }),
);

const PEER_HEADER = "x-test-peer";

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    TestCredential.layer,
    ControlPlaneEndpoint.layer({
      extraRoutes: laterRoutes,
      peerAddress: (request) => request.headers.get(PEER_HEADER) ?? "127.0.0.1",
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

let origin = "";
let token = "";
const LAN = { [PEER_HEADER]: "192.168.1.77" };

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      origin = (yield* ControlPlaneEndpoint).origin;
      token = Redacted.value((yield* TestCredential).token);
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

const toolsList = (path: string, headers: Record<string, string>) =>
  fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

const calls = () =>
  runtime.runPromise(
    Effect.flatMap(ControlPlaneEndpoint, (endpoint) => endpoint.callCount),
  );

describe("the listener, with a peer on the network", () => {
  test("an MCP route is a 404 before it runs, even with a good bearer; on loopback it serves", async () => {
    const before = await calls();
    for (const path of AGENT_PATHS) {
      const refused = await toolsList(path, LAN);
      expect({ path, status: refused.status }).toEqual({ path, status: 404 });
    }
    // Refused before the route: nothing reached the MCP layer, which counts every
    // authenticated request — as the loopback call below shows.
    expect(await calls()).toBe(before);
    expect((await toolsList(MCP_PATH, {})).status).toBe(200);
    expect(await calls()).toBe(before + 1);
  });

  test("a route added later without a guard is refused to the network by default", async () => {
    const lan = await fetch(`${origin}/api/v1/someday/hook`, {
      method: "POST",
      headers: LAN,
    });
    expect(lan.status).toBe(404);
    const local = await fetch(`${origin}/api/v1/someday/hook`, {
      method: "POST",
    });
    expect(await local.text()).toBe("hook ran");
  });

  test("health answers the network", async () => {
    const response = await fetch(`${origin}/api/v1/health`, { headers: LAN });
    expect(response.status).toBe(200);
  });

  test("a handler sees the peer the listener saw", async () => {
    const lan = await fetch(`${origin}/peer-echo`, { headers: LAN });
    expect(await lan.text()).toBe("192.168.1.77");
    const local = await fetch(`${origin}/peer-echo`);
    expect(await local.text()).toBe("127.0.0.1");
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
    // 127.0.0.2 stands in for a LAN address: it is not 127.0.0.1, and binding it exposes
    // nothing to the network.
    const seen = await listening("127.0.0.2");
    expect(seen.hosts).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect(seen.loopback).toBe(200);
    expect(seen.exposed).toBe(200);
  });
});
