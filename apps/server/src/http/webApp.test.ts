/**
 * The web build served by the control plane (release design §2), against a real listener
 * and a temp build folder: what is served, with which caching, and — the review focus —
 * what is never served: a byte outside the build, or `index.html` for an API path.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ControlPlaneEndpoint } from "./controlPlane";
import {
  IMMUTABLE_CACHE,
  NO_CACHE,
  resolveWebFile,
  webAppRoutes,
} from "./webApp";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";

const scratch = mkdtempSync(join(tmpdir(), "bit-web-app-"));
const build = join(scratch, "build");
const OUTSIDE = "OUTSIDE-THE-BUILD";
const INDEX = "<!doctype html><title>bit</title><div id=app-shell></div>";

mkdirSync(join(build, "_app", "immutable"), { recursive: true });
writeFileSync(join(build, "index.html"), INDEX);
writeFileSync(
  join(build, "_app", "immutable", "a.js"),
  "export const a = 1;\n",
);
writeFileSync(join(build, "favicon.png"), new Uint8Array([137, 80, 78, 71]));
// Beside the build, where a traversal would land.
writeFileSync(join(scratch, "secret.txt"), OUTSIDE);
mkdirSync(join(scratch, "etc"));
writeFileSync(join(scratch, "etc", "passwd"), OUTSIDE);

/** One API route, so "an unknown API path" is told apart from "no API at all". */
const knownApi = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add(
      "GET",
      "/api/v1/known",
      Effect.succeed(HttpServerResponse.jsonUnsafe({ known: true })),
    );
  }),
);

const runtime = ManagedRuntime.make(
  ControlPlaneEndpoint.layer({
    extraRoutes: Layer.mergeAll(knownApi, webAppRoutes(build)),
  }).pipe(
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provide(
      TargetStores.ofStore("t").pipe(
        Layer.provide(ObservationStore.layer(join(scratch, "cp.sqlite"))),
      ),
    ),
  ),
);

let origin = "";
let port = 0;

beforeAll(async () => {
  origin = await runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => endpoint.origin),
  );
  port = Number(new URL(origin).port);
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * A request sent byte for byte, so a path reaches the server exactly as written: `fetch`
 * (and any URL parser) folds `/../` away before it leaves the client.
 */
const rawGet = (path: string): Promise<{ status: number; text: string }> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
      );
    });
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/u.exec(received)?.[1] ?? 0);
      resolve({ status, text: received });
    });
  });

describe("the web build on the control plane's port", () => {
  test("/ and a client-side route answer index.html, uncached", async () => {
    for (const path of ["/", "/targets/x/goal"]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("cache-control"), path).toBe(NO_CACHE);
      expect(response.headers.get("content-type"), path).toContain("text/html");
      expect(await response.text(), path).toBe(INDEX);
    }
  });

  test("a missing asset is a 404, not the page; a client route with a dot still gets the page (review n1)", async () => {
    for (const path of [
      "/_app/immutable/chunks/from-an-older-build.js",
      "/_app/version.json",
      "/robots.txt",
      "/apple-touch-icon.png",
    ]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("<!doctype html>");
    }
    for (const path of [
      "/t/shop/goals/goal_1",
      "/t/shop/settings/agents/a.b",
    ]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toBe(INDEX);
    }
  });

  test("an immutable asset is served as itself, cacheable for a year", async () => {
    const response = await fetch(`${origin}/_app/immutable/a.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE_CACHE);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toBe("export const a = 1;\n");
  });

  test("another file is served as itself, uncached", async () => {
    const response = await fetch(`${origin}/favicon.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_CACHE);
    expect(response.headers.get("content-type")).toContain("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );
  });

  test("a path out of the build is a 404 and never a byte outside it", async () => {
    for (const path of [
      "/../etc/passwd",
      "/../secret.txt",
      "/%2e%2e/%2e%2e/etc/passwd",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/%2e%2e%2fsecret.txt",
      "/_app/..%2f..%2fsecret.txt",
      "/..%5csecret.txt",
    ]) {
      const response = await rawGet(path);
      expect(response.text, path).not.toContain(OUTSIDE);
      // Folded by the server's own URL parser into a path inside the build (then the app
      // shell), or refused: either way not the file outside.
      expect([200, 404], path).toContain(response.status);
      if (response.status === 200) expect(response.text, path).toContain(INDEX);
    }
  });

  test("an encoded traversal the URL parser leaves alone is refused outright", async () => {
    // `%2f` survives URL parsing, so this is the case the check on the decoded path is for.
    const response = await rawGet("/..%2fsecret.txt");
    expect(response.status).toBe(404);
  });

  test("an unknown API path stays an API 404, never index.html", async () => {
    for (const path of [
      "/api/v1/nope",
      "/api/v1/targets/x/nope",
      "/api/nope",
    ]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("<!doctype html>");
    }
    // …while a real one still answers, and so does health.
    expect(await (await fetch(`${origin}/api/v1/known`)).json()).toEqual({
      known: true,
    });
    expect((await fetch(`${origin}/api/v1/health`)).status).toBe(200);
  });

  test("a POST to / is not answered with index.html", async () => {
    const response = await fetch(`${origin}/`, { method: "POST", body: "x" });
    expect([404, 405]).toContain(response.status);
    expect(await response.text()).not.toContain("<!doctype html>");
  });
});

describe("resolveWebFile, the path check on its own", () => {
  test("refuses every decoded path that leaves the folder", () => {
    for (const path of [
      "/../etc/passwd",
      "/..%2f..%2fetc%2fpasswd",
      "/%2e%2e/%2e%2e/etc/passwd",
      "/a/../../secret.txt",
      "/%00",
      "/%E0%A4%A",
    ]) {
      expect(resolveWebFile(build, path)._tag, path).toBe("refused");
    }
  });

  test("an API path is the API's, a file is a file, anything else is the index", () => {
    expect(resolveWebFile(build, "/api/v1/nope")._tag).toBe("api");
    expect(resolveWebFile(build, "/api")._tag).toBe("api");
    expect(resolveWebFile(build, "/apiary")._tag).toBe("index");
    expect(resolveWebFile(build, "/favicon.png")).toEqual({
      _tag: "file",
      path: join(build, "favicon.png"),
      immutable: false,
    });
    expect(resolveWebFile(build, "/_app/immutable/a.js")).toMatchObject({
      _tag: "file",
      immutable: true,
    });
    expect(resolveWebFile(build, "/_app")._tag).toBe("missing");
    expect(resolveWebFile(build, "/_app/immutable/gone.js")._tag).toBe(
      "missing",
    );
    expect(resolveWebFile(build, "/favicon.ico")._tag).toBe("missing");
    expect(resolveWebFile(build, "/t/x.y")._tag).toBe("index");
    expect(resolveWebFile(build, "/")._tag).toBe("index");
  });
});
