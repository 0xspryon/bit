/**
 * The web app's error reporting on the server side (plan Task 4): the config route the
 * browser asks after login, and the tunnel its SDK posts envelopes through.
 *
 * Built as `main.ts` builds it — `browserNetworkRoutes` as the endpoint's
 * `networkRoutes` — with a request's `x-test-peer` header as its address, so a LAN peer
 * can be played from loopback. The recorder (`errors/recorder.ts`) stands in for Rustrak.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime } from "effect";

import { browserNetworkRoutes } from "./browserApi";
import { BrowserSessions } from "./browserSessions";
import { ControlPlaneEndpoint } from "./controlPlane";
import { ERROR_TUNNEL_MAX_BYTES, envelopeHeaderOf } from "./errorTunnel";
import { startRecorder, type Recorder } from "../errors/recorder";
import { ScopeImporter } from "../import/scopeImporter";
import { HarnessResolver } from "../harness/resolver";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { GoalConversations } from "../plan/goalConversation";
import { GoalCriticalActions } from "../plan/criticalActions";
import { GoalWindDowns } from "../plan/goalWindDown";
import { PlanSupervisor } from "../plan/planSupervisor";
import { RunNarrations } from "../run/narration";
import { RunSupervisor } from "../run/supervisor";
import type { ErrorReportingConfig } from "@bit/contracts";

const PASSWORD = "error-tunnel-pass";
const LAN_PEER = "192.168.1.77";

interface Served {
  readonly api: string;
  readonly token: string;
  readonly dispose: () => Promise<void>;
}

const bases: string[] = [];

/** One endpoint, as `main.ts` builds its browser routes, with or without a DSN. */
const serve = async (
  errorReporting: ErrorReportingConfig | undefined,
): Promise<Served> => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bit-error-tunnel-")));
  bases.push(base);
  const fleet = FleetStore.layer(fleetRootsAt(join(base, "hunt")));
  const targetStores = TargetStores.layer.pipe(Layer.provide(fleet));
  const layer = Layer.unwrap(
    Effect.map(Effect.context<RunNarrations>(), (shared) =>
      ControlPlaneEndpoint.layer({
        peerAddress: (request) =>
          request.headers.get("x-test-peer") ?? "127.0.0.1",
        networkRoutes: browserNetworkRoutes({
          workspaceRoot: base,
          errorReporting,
        }).pipe(
          Layer.provide(BrowserSessions.layerWithPassword(PASSWORD)),
          Layer.provide(GoalWindDowns.none),
          Layer.provide(GoalCriticalActions.unavailable),
          Layer.provide(ScopeImporter.unavailable),
          Layer.provide(targetStores),
          Layer.provide(fleet),
          Layer.provide(RunSupervisor.unavailable),
          Layer.provide(PlanSupervisor.unavailable),
          Layer.provide(
            GoalConversations.unavailable.pipe(Layer.provide(targetStores)),
          ),
          Layer.provide(HarnessResolver.empty),
          Layer.provide(Layer.succeedContext(shared)),
          Layer.orDie,
        ),
      }),
    ),
  ).pipe(
    Layer.provideMerge(RunNarrations.layer),
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provide(
      TargetStores.ofStore("t").pipe(
        Layer.provide(ObservationStore.layer(join(base, "served.sqlite"))),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const endpoint = await runtime.runPromise(ControlPlaneEndpoint);
  const api = `${endpoint.origin}/api/v1`;
  const opened = await fetch(`${api}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const token = String(
    ((await opened.json()) as Record<string, unknown>)["token"],
  );
  return { api, token, dispose: () => runtime.dispose() };
};

afterAll(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

/** An envelope as the web SDK builds one: header line, item header, item payload. */
const envelopeFor = (dsn: string, message = "a browser error"): string =>
  [
    JSON.stringify({ event_id: "0".repeat(32), dsn, sent_at: "2026-12-20" }),
    JSON.stringify({ type: "event" }),
    JSON.stringify({ message, level: "error", platform: "javascript" }),
  ].join("\n");

const post = (
  api: string,
  body: BodyInit,
  headers: Record<string, string> = {},
) =>
  fetch(`${api}/errors`, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body,
  });

describe("with BIT_ERROR_DSN set", () => {
  let recorder: Recorder;
  let served: Served;
  const config = (): ErrorReportingConfig => ({
    dsn: recorder.dsn,
    release: "bit@0.0.0-test",
    environment: "test",
  });

  beforeAll(async () => {
    recorder = await startRecorder();
    served = await serve(config());
  });
  afterAll(async () => {
    await served.dispose();
    await recorder.stop();
  });

  const bearer = () => ({ authorization: `Bearer ${served.token}` });

  test("the config route hands a signed-in browser the DSN, the release and the environment", async () => {
    const answer = await fetch(`${served.api}/error-reporting`, {
      headers: bearer(),
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(config());
  });

  test("the config route refuses a browser that is not signed in", async () => {
    const answer = await fetch(`${served.api}/error-reporting`);
    expect(answer.status).toBe(401);
  });

  test("an envelope for this server's DSN is forwarded byte for byte, with nothing of the browser's request", async () => {
    const before = recorder.requests().length;
    const body = envelopeFor(recorder.dsn, "héllo — a browser error");
    const answer = await post(served.api, body, {
      ...bearer(),
      cookie: "bit-session=should-not-travel",
    });
    expect(answer.status).toBe(200);
    const forwarded = recorder.requests().slice(before);
    expect(forwarded.length).toBe(1);
    const request = forwarded[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/api/7/envelope/");
    expect(request.search).toBe(
      `?sentry_key=${new URL(recorder.dsn).username}`,
    );
    expect(Buffer.from(request.body).equals(Buffer.from(body))).toBe(true);
    expect(request.headers["content-type"]).toBe(
      "application/x-sentry-envelope",
    );
    expect(request.headers["cookie"]).toBeUndefined();
    expect(request.headers["authorization"]).toBeUndefined();
  });

  describe("refusals forward nothing (Review Focus 3)", () => {
    const refused = async (
      expected: number,
      send: () => Promise<Response>,
    ): Promise<void> => {
      const before = recorder.requests().length;
      const answer = await send();
      expect(answer.status).toBe(expected);
      // Long enough for a forward that should not have happened to land.
      await Bun.sleep(50);
      expect(recorder.requests().length).toBe(before);
    };

    test("a different DSN in the envelope → 403", async () => {
      const foreign = recorder.dsn.replace("/7", "/8");
      await refused(403, () =>
        post(served.api, envelopeFor(foreign), bearer()),
      );
      const otherKey = recorder.dsn.replace(/\/\/[^@]+@/u, "//deadbeef@");
      await refused(403, () =>
        post(served.api, envelopeFor(otherKey), bearer()),
      );
      const otherHost = recorder.dsn.replace("127.0.0.1", "errors.example");
      await refused(403, () =>
        post(served.api, envelopeFor(otherHost), bearer()),
      );
      const noDsn = [
        JSON.stringify({ event_id: "0".repeat(32) }),
        JSON.stringify({ type: "event" }),
        "{}",
      ].join("\n");
      await refused(403, () => post(served.api, noDsn, bearer()));
    });

    test("not signed in → 401, with or without a bearer", async () => {
      await refused(401, () => post(served.api, envelopeFor(recorder.dsn)));
      await refused(401, () =>
        post(served.api, envelopeFor(recorder.dsn), {
          authorization: "Bearer not-a-session",
        }),
      );
    });

    test("a body over 1 MiB → 413", async () => {
      const big =
        envelopeFor(recorder.dsn) +
        "\n" +
        "x".repeat(ERROR_TUNNEL_MAX_BYTES + 1);
      await refused(413, () => post(served.api, big, bearer()));
    });

    test("a first line that is not JSON → 400", async () => {
      await refused(400, () =>
        post(served.api, `not json\n{"type":"event"}\n{}`, bearer()),
      );
      await refused(400, () =>
        post(served.api, `[1,2]\n{"type":"event"}\n{}`, bearer()),
      );
    });
  });

  test("a peer on the LAN reaches both routes: they are on the network registrar, not loopback's", async () => {
    const lan = { "x-test-peer": LAN_PEER };
    const config = await fetch(`${served.api}/error-reporting`, {
      headers: { ...lan, ...bearer() },
    });
    expect(config.status).toBe(200);
    const before = recorder.requests().length;
    const tunnelled = await post(served.api, envelopeFor(recorder.dsn), {
      ...lan,
      ...bearer(),
    });
    expect(tunnelled.status).toBe(200);
    expect(recorder.requests().length).toBe(before + 1);
    // And without a session the LAN peer is told 401 — the route is there — not 404.
    const anonymous = await post(served.api, envelopeFor(recorder.dsn), lan);
    expect(anonymous.status).toBe(401);
  });
});

describe("when the error server does not answer", () => {
  test("the tunnel answers 502 and nothing is thrown", async () => {
    const recorder = await startRecorder();
    const dsn = recorder.dsn;
    await recorder.stop();
    const served = await serve({ dsn, release: "bit@x", environment: "test" });
    try {
      const answer = await post(served.api, envelopeFor(dsn), {
        authorization: `Bearer ${served.token}`,
      });
      expect(answer.status).toBe(502);
    } finally {
      await served.dispose();
    }
  });
});

describe("with BIT_ERROR_DSN unset", () => {
  let served: Served;
  beforeAll(async () => {
    served = await serve(undefined);
  });
  afterAll(() => served.dispose());

  test("the config route answers null, and the tunnel is not there", async () => {
    const authorization = `Bearer ${served.token}`;
    const config = await fetch(`${served.api}/error-reporting`, {
      headers: { authorization },
    });
    expect(config.status).toBe(200);
    expect(await config.json()).toBeNull();
    const tunnel = await post(
      served.api,
      envelopeFor("http://k@127.0.0.1:1/7"),
      { authorization },
    );
    expect(tunnel.status).toBe(404);
  });
});

describe("envelopeHeaderOf", () => {
  test("reads the first line as an object, and nothing else as one", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(envelopeHeaderOf(bytes('{"dsn":"x"}\n{}'))).toEqual({ dsn: "x" });
    expect(envelopeHeaderOf(bytes('{"dsn":"x"}'))).toEqual({ dsn: "x" });
    expect(envelopeHeaderOf(bytes("null\n{}"))).toBeUndefined();
    expect(envelopeHeaderOf(bytes('"s"\n{}'))).toBeUndefined();
    expect(envelopeHeaderOf(new Uint8Array([0xff, 0x0a]))).toBeUndefined();
  });
});
