/**
 * The web app's error reporting (plan Task 5): what the SDK is started with, that it is
 * started once, that nothing is reported before it is, and what its transport does with
 * the tunnel's answers.
 *
 * The SDK is stood in for at the seam `errorReportingWith` takes, except for
 * `createTransport`, which is the real one: the transport under test is the bearer-reading
 * `fetch` handed to it, and the real `createTransport` is what decides whether a `401`
 * becomes an exception, a log or nothing. The tunnel is a local `Bun.serve`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/svelte";

import {
  errorReportingWith,
  type ReportingSdk,
} from "../src/lib/errorReporting";

interface Recorded {
  readonly inits: Sentry.BrowserOptions[];
  readonly captured: unknown[];
  readonly tags: Record<string, string>[];
}

const fakeSdk = (): { sdk: ReportingSdk; recorded: Recorded } => {
  const recorded: Recorded = { inits: [], captured: [], tags: [] };
  const sdk: ReportingSdk = {
    init: (options) => {
      recorded.inits.push(options);
    },
    createTransport: Sentry.createTransport,
    withScope: ((callback: (scope: Sentry.Scope) => unknown) => {
      const tags: Record<string, string> = {};
      recorded.tags.push(tags);
      return callback({
        setTag: (key: string, value: string) => {
          tags[key] = value;
        },
        setContext: () => undefined,
      } as unknown as Sentry.Scope);
    }) as typeof Sentry.withScope,
    captureException: ((error: unknown) => {
      recorded.captured.push(error);
      return "event-id";
    }) as typeof Sentry.captureException,
  };
  return { sdk, recorded };
};

const CONFIG = {
  dsn: "http://0123456789abcdef0123456789abcdef@127.0.0.1:9/7",
  release: "bit@0.0.0-test",
  environment: "test",
} as const;

describe("starting", () => {
  test("the SDK is given the DSN, the release, the environment and bit's own tunnel", () => {
    const { sdk, recorded } = fakeSdk();
    errorReportingWith(sdk).start(
      CONFIG,
      () => "t",
      "http://192.168.1.10:9292",
    );
    expect(recorded.inits.length).toBe(1);
    const options = recorded.inits[0]!;
    expect(options.dsn).toBe(CONFIG.dsn);
    expect(options.release).toBe("bit@0.0.0-test");
    expect(options.environment).toBe("test");
    expect(options.tunnel).toBe("http://192.168.1.10:9292/api/v1/errors");
    expect(options.sendClientReports).toBe(false);
    expect(typeof options.transport).toBe("function");
    // Release-health sessions are not errors and are left out; the rest are kept.
    const integrations = options.integrations as (
      defaults: { name: string }[],
    ) => { name: string }[];
    expect(
      integrations([
        { name: "GlobalHandlers" },
        { name: "BrowserSession" },
        { name: "LinkedErrors" },
      ]).map((integration) => integration.name),
    ).toEqual(["GlobalHandlers", "LinkedErrors"]);
  });

  test("a second start changes nothing", () => {
    const { sdk, recorded } = fakeSdk();
    const reporting = errorReportingWith(sdk);
    reporting.start(CONFIG, () => "t");
    reporting.start({ ...CONFIG, environment: "other" }, () => "u");
    expect(recorded.inits.length).toBe(1);
    expect(recorded.inits[0]!.environment).toBe("test");
  });

  test("before it starts, a failed API call and an unexpected error report nothing", () => {
    const { sdk, recorded } = fakeSdk();
    const reporting = errorReportingWith(sdk);
    reporting.reportApiFailure(new Error("boom"), {
      method: "GET",
      path: "/api/v1/targets",
    });
    reporting.reportUnexpected(new Error("boom"), { status: 500 });
    expect(recorded.captured.length).toBe(0);
    expect(reporting.started()).toBe(false);
  });

  test("after it starts, a failed API call is reported with its method and path", () => {
    const { sdk, recorded } = fakeSdk();
    const reporting = errorReportingWith(sdk);
    reporting.start(CONFIG, () => "t");
    reporting.reportApiFailure(
      { _tag: "SomethingOdd", detail: "x" },
      { method: "POST", path: "/api/v1/targets" },
    );
    expect(recorded.captured.length).toBe(1);
    const error = recorded.captured[0] as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("SomethingOdd");
    expect(error.message).toContain('"detail":"x"');
    expect(recorded.tags[0]).toEqual({
      source: "api",
      method: "POST",
      path: "/api/v1/targets",
    });
  });
});

describe("the transport", () => {
  interface Hit {
    readonly authorization: string | null;
    readonly body: string;
  }
  const hits: Hit[] = [];
  let answer = 200;
  let tunnel: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    tunnel = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        hits.push({
          authorization: request.headers.get("authorization"),
          body: await request.text(),
        });
        return new Response(null, { status: answer });
      },
    });
  });
  afterAll(async () => {
    await tunnel.stop(true);
  });

  /** The transport the SDK would build, over the tunnel above. */
  const transportWith = (token: () => string | undefined) => {
    const { sdk, recorded } = fakeSdk();
    const reporting = errorReportingWith(sdk);
    const origin = `http://127.0.0.1:${tunnel.port}`;
    reporting.start(CONFIG, token, origin);
    const options = recorded.inits[0]!;
    const dropped: string[] = [];
    const transport = options.transport!({
      url: options.tunnel!,
      recordDroppedEvent: (reason: string) => {
        dropped.push(reason);
      },
    } as never);
    return { transport, recorded, dropped };
  };

  const envelope = (message: string) =>
    [
      { event_id: "0".repeat(32), sent_at: new Date().toISOString() },
      [[{ type: "event" }, { message, level: "error" }]],
    ] as unknown as Parameters<
      ReturnType<typeof Sentry.createTransport>["send"]
    >[0];

  test("each send carries the bearer as it is at that moment", async () => {
    let token: string | undefined = "first-session";
    const { transport } = transportWith(() => token);
    hits.length = 0;
    answer = 200;
    await transport.send(envelope("one"));
    token = "second-session";
    await transport.send(envelope("two"));
    expect(hits.map((hit) => hit.authorization)).toEqual([
      "Bearer first-session",
      "Bearer second-session",
    ]);
    expect(hits[0]!.body).toContain('"message":"one"');
  });

  test("signed out, nothing is sent", async () => {
    const { transport } = transportWith(() => undefined);
    hits.length = 0;
    await transport.send(envelope("nobody"));
    expect(hits.length).toBe(0);
  });

  test("a 401 from the tunnel is dropped quietly: not thrown, not logged, not reported", async () => {
    const errors = spyOn(console, "error");
    const warnings = spyOn(console, "warn");
    try {
      const { transport, recorded } = transportWith(() => "expired-session");
      hits.length = 0;
      answer = 401;
      const sent = await transport.send(envelope("after expiry"));
      expect(hits.length).toBe(1);
      expect(sent.statusCode).toBe(401);
      expect(recorded.captured.length).toBe(0);
      expect(errors).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
      answer = 200;
    }
  });
});

/*
 * er fix 1, L3: the SDK is its own chunk, loaded by the first start only. No module of the
 * app imports `@sentry/*`'s code statically, so a tab of a server without a DSN never
 * downloads or runs it; `errorReporting.ts` loads it with `import()`.
 */
describe("the SDK is loaded only when the server gives a DSN (er fix 1, L3)", () => {
  test("no app module imports @sentry statically; errorReporting.ts loads it on start", async () => {
    const root = new URL("../src/", import.meta.url).pathname;
    const eager: string[] = [];
    for await (const path of new Bun.Glob("**/*.{ts,svelte}").scan({
      cwd: root,
    })) {
      const text = await Bun.file(`${root}${path}`).text();
      for (const statement of text.matchAll(
        /^\s*(?:import\s+(?!type\s)(?:[^;]*?\sfrom\s*)?|export\s(?!type\s)[^;]*?\sfrom\s*)["']@sentry\/[^"']*["']/gmu,
      ))
        eager.push(`${path}: ${statement[0].trim()}`);
    }
    expect(eager).toEqual([]);
    expect(await Bun.file(`${root}lib/errorReporting.ts`).text()).toContain(
      'import("@sentry/svelte")',
    );
  });
});
