/**
 * The server's error reporting, against the envelope recorder (error-reporting plan Task 2).
 *
 * Each test starts the SDK on the recorder's DSN and closes it after, so the SDK's one
 * global client never leaks from one test into the next. The SDK's process handlers are
 * left out here — they end the process, and this process is the suite — and are checked in
 * a child process instead ({@link UNCAUGHT}).
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { Cause, Data, Effect, Logger } from "effect";

import { itemsOf, startRecorder } from "./recorder";
import {
  CUT_AT_BYTES,
  ReportedCause,
  cutString,
  initErrorReporting,
  releaseOf,
  reportingLayer,
  reportingLogger,
  type ErrorReporter,
} from "./reporting";

const recorder = await startRecorder();
let reporter: ErrorReporter | undefined;

afterEach(async () => {
  await reporter?.close(2_000);
  reporter = undefined;
});
afterAll(async () => {
  await recorder.stop();
});

const start = async (dsn: string = recorder.dsn): Promise<ErrorReporter> => {
  const started = await initErrorReporting({
    dsn,
    release: "bit@0.0.0-test",
    environment: "test",
    processHandlers: false,
  });
  if (started === undefined) throw new Error("reporting did not start");
  reporter = started;
  return started;
};

/**
 * Runs `effect` with the reporting logger and no console one: what is asserted is what was
 * sent, and a five-megabyte message on the suite's console helps nobody.
 */
const run = (effect: Effect.Effect<void>, with_: ErrorReporter) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Logger.layer([reportingLogger(with_)]))),
  );

/** The events the recorder has, after the reporter sent what it holds. */
const eventsAfterFlush = async (
  with_: ErrorReporter,
  before: number,
): Promise<readonly Record<string, unknown>[]> => {
  await with_.flush(5_000);
  return itemsOf(recorder.envelopes().slice(before), "event");
};

class StoreUnreachable extends Data.TaggedError("StoreUnreachable")<{
  readonly operation: string;
  readonly detail: string;
}> {}

describe("which logs are reported", () => {
  test("an Error log with a cause: one event at error, with release, environment, tags and the pretty cause", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    await run(
      Effect.logError(
        "a triage run failed",
        Cause.fail(
          new StoreUnreachable({
            operation: "insert",
            detail: "SQLITE_BUSY on hunt.sqlite",
          }),
        ),
      ).pipe(
        Effect.annotateLogs({ targetId: "alpha", goalId: "gol_1" }),
        Effect.withLogSpan("tick"),
      ),
      with_,
    );
    const events = await eventsAfterFlush(with_, before);
    expect(events).toHaveLength(1);
    const event = events[0] ?? {};
    expect(event["level"]).toBe("error");
    expect(event["release"]).toBe("bit@0.0.0-test");
    expect(event["environment"]).toBe("test");
    expect(event["message"]).toBe("a triage run failed");
    expect(event["tags"]).toMatchObject({ targetId: "alpha", goalId: "gol_1" });
    const extra = event["extra"] as Record<string, unknown>;
    expect(String(extra["cause"])).toContain("StoreUnreachable");
    const contexts = event["contexts"] as Record<
      string,
      Record<string, unknown>
    >;
    expect(contexts["error"]).toMatchObject({
      _tag: "StoreUnreachable",
      operation: "insert",
      detail: "SQLITE_BUSY on hunt.sqlite",
    });
    expect(Object.keys(contexts["bit"]?.["spans"] ?? {})).toEqual(["tick"]);
    const exception = event["exception"] as {
      values: { type: string; value: string; stacktrace?: unknown }[];
    };
    // A tagged error with no message of its own is titled by its fields.
    expect(exception.values.at(-1)?.type).toBe("StoreUnreachable");
    expect(exception.values.at(-1)?.value).toContain("SQLITE_BUSY");
    expect(exception.values.at(-1)?.stacktrace).toBeDefined();
  });

  test("bit's usual shape, a record holding the cause, is reported, its other fields as tags", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    await run(
      Effect.logError("a target's interrupted triage could not be picked up", {
        targetId: "beta",
        attempts: 2,
        cause: Cause.die(new Error("disk went away")),
      }),
      with_,
    );
    const events = await eventsAfterFlush(with_, before);
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      targetId: "beta",
      attempts: "2",
    });
    expect(
      String((events[0]?.["extra"] as Record<string, unknown>)["cause"]),
    ).toContain("disk went away");
  });

  test("a typed failure that is not an Error, under `cause`, counts too; a string there does not", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    await run(
      Effect.gen(function* () {
        yield* Effect.logError("a run could not be settled", {
          attemptId: "att_1",
          cause: { _tag: "SettleRefused", detail: "fenced" },
        });
        yield* Effect.logError("only a description", {
          attemptId: "att_2",
          cause: "SettleRefused: fenced",
        });
      }),
      with_,
    );
    const events = await eventsAfterFlush(with_, before);
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({ attemptId: "att_1" });
    expect(JSON.stringify(events[0])).toContain("fenced");
  });

  test("a Warning with a cause reports at warning; an Error value as a part counts as the cause", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    await run(
      Effect.logWarning("skills could not be written", new Error("EACCES")),
      with_,
    );
    const events = await eventsAfterFlush(with_, before);
    expect(events.map((event) => event["level"])).toEqual(["warning"]);
  });

  test("a cause handed over through ReportedCause is reported and not printed", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    const printed: unknown[] = [];
    await run(
      Effect.logError("GET /x answered 500").pipe(
        Effect.provideService(
          ReportedCause,
          Cause.die(new Error("handed over, not printed")),
        ),
        Effect.provide(
          Logger.layer(
            [Logger.make((options) => printed.push(options.message))],
            { mergeWithExisting: true },
          ),
        ),
      ),
      with_,
    );
    const events = await eventsAfterFlush(with_, before);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(printed)).not.toContain("handed over");
  });

  test("Info, Debug, and a Warning or Error without a failure, report nothing", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    await run(
      Effect.gen(function* () {
        yield* Effect.logInfo("started", Cause.fail(new Error("info cause")));
        yield* Effect.logDebug("debug", new Error("debug error"));
        yield* Effect.logWarning("a notice", { detail: "no failure here" });
        yield* Effect.logError("HARNESS names no harness", { asked: "x" });
      }),
      with_,
    );
    expect(await eventsAfterFlush(with_, before)).toEqual([]);
  });

  test("with no DSN nothing starts and nothing is ever sent", async () => {
    const before = recorder.requests().length;
    expect(
      await initErrorReporting({
        dsn: undefined,
        release: "bit@source",
        environment: "development",
      }),
    ).toBeUndefined();
    expect(
      await initErrorReporting({ dsn: "", release: "x", environment: "y" }),
    ).toBeUndefined();
    await Effect.runPromise(
      Effect.logError("x", Cause.fail(new Error("y"))).pipe(
        Effect.provide(reportingLayer(undefined)),
        Effect.provide(Logger.layer([])),
      ),
    );
    await Bun.sleep(200);
    expect(recorder.requests().length).toBe(before);
  });

  test("the release is bit@<version>, or bit@source", () => {
    expect(releaseOf("1.2.3")).toBe("bit@1.2.3");
    expect(releaseOf(undefined)).toBe("bit@source");
  });
});

describe("what an event never carries, and how big it may be", () => {
  test("a marker in the process environment is absent from every byte sent", async () => {
    const marker = `er-marker-${crypto.randomUUID()}`;
    process.env["BIT_ER_TEST_MARKER"] = marker;
    try {
      const before = recorder.requests().length;
      const with_ = await start();
      await run(
        Effect.logError("with the environment set", Cause.fail(new Error("x"))),
        with_,
      );
      await with_.flush(5_000);
      const sent = recorder.requests().slice(before);
      expect(sent.length).toBeGreaterThan(0);
      for (const request of sent) {
        expect(new TextDecoder().decode(request.body)).not.toContain(marker);
      }
    } finally {
      delete process.env["BIT_ER_TEST_MARKER"];
    }
  });

  test("a 5 MB message and cause are each cut at 200 KB, saying how big they were", async () => {
    const before = recorder.envelopes().length;
    const with_ = await start();
    const huge = "x".repeat(5 * 1024 * 1024);
    await run(Effect.logError(huge, Cause.fail(new Error(huge))), with_);
    const events = await eventsAfterFlush(with_, before);
    expect(events).toHaveLength(1);
    const event = events[0] ?? {};
    const message = String(event["message"]);
    expect(
      message.endsWith(`[cut at 200 KB of ${String(5 * 1024 * 1024)} bytes]`),
    ).toBe(true);
    expect(message.length).toBeLessThan(CUT_AT_BYTES + 100);
    const cause = String((event["extra"] as Record<string, unknown>)["cause"]);
    expect(cause.length).toBeLessThan(CUT_AT_BYTES + 100);
    expect(cause).toContain("[cut at 200 KB of");
    const sent = recorder.requests().at(-1)?.body.length ?? 0;
    expect(sent).toBeLessThan(2 * 1024 * 1024);
  });

  test("a string cut on a multi-byte character stays valid", () => {
    const cut = cutString("\u00e9".repeat(CUT_AT_BYTES));
    expect(cut).toContain("[cut at 200 KB of");
    expect(cut).not.toContain("\uFFFD");
    expect(cutString("short")).toBe("short");
  });
});

describe("Rustrak unreachable (the VPN is down)", () => {
  test("a logged failure returns at once, the send failure is said on the console, and nothing logs through Effect", async () => {
    const gone = await startRecorder();
    const dsn = gone.dsn;
    await gone.stop();
    const warned: string[] = [];
    // Every console method, so a log made through any Effect runtime — the default one
    // prints to the console too — is seen, not only the loggers this test installs.
    const said: string[] = [];
    const spies = (["log", "info", "debug", "error"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args) => {
        said.push(args.map(String).join(" "));
      }),
    );
    const warn = spyOn(console, "warn").mockImplementation((...args) => {
      const line = args.map(String).join(" ");
      warned.push(line);
      said.push(line);
    });
    const logged: string[] = [];
    try {
      const with_ = await start(dsn);
      const began = performance.now();
      await Effect.runPromise(
        Effect.logError(
          "while the VPN is down",
          Cause.fail(new Error("x")),
        ).pipe(
          // One layer for both: two `Logger.layer`s merged side by side each set the
          // whole logger set, and one of them wins.
          Effect.provide(
            Logger.layer([
              reportingLogger(with_),
              Logger.make((options) => {
                logged.push(`${options.logLevel}`);
              }),
            ]),
          ),
        ),
      );
      expect(performance.now() - began).toBeLessThan(100);
      await with_.flush(3_000);
      await Bun.sleep(200);
      expect(warned.some((line) => line.includes("could not be sent"))).toBe(
        true,
      );
      // The one log this test made, and no other: the failure to send never went through
      // the Effect logger.
      expect(logged).toEqual(["Error"]);
      // And it was said once, as bit's own console line, not also as an Effect log line.
      const aboutTheSend = said.filter((line) =>
        line.includes("could not be sent"),
      );
      expect(aboutTheSend).toHaveLength(1);
      expect(
        aboutTheSend[0]?.startsWith("bit: an error report could not be sent"),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }
  });
});

const UNCAUGHT = join(import.meta.dir, "fixtures", "uncaught.ts");

describe("a defect that escapes the Effect runtime", () => {
  for (const how of ["rejection", "thrown"] as const) {
    test(`is reported by the SDK's handler (${how}), with the defect, and the environment stays out`, async () => {
      const before = recorder.envelopes().length;
      const marker = `er-child-marker-${crypto.randomUUID()}`;
      const child = Bun.spawn(["bun", UNCAUGHT, how], {
        env: {
          PATH: process.env["PATH"] ?? "",
          RECORDER_DSN: recorder.dsn,
          BIT_ER_TEST_MARKER: marker,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await child.exited;
      expect(code).not.toBe(0);
      const envelopes = await recorder.waitFor(before + 1, 5_000);
      const events = itemsOf(envelopes.slice(before), "event");
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(["fatal", "error"]).toContain(String(events[0]?.["level"]));
      expect(JSON.stringify(events[0])).toContain("a defect nobody caught");
      expect(events[0]?.["release"]).toBe("bit@fixture");
      for (const request of recorder.requests().slice(-events.length)) {
        expect(new TextDecoder().decode(request.body)).not.toContain(marker);
      }
    });
  }
});

const SDK_LOADED = join(import.meta.dir, "fixtures", "sdkLoaded.ts");

/** What the fixture says of a process started with `dsn` (`-` for none). */
const sdkLoadedWith = async (
  dsn: string,
): Promise<{ readonly started: boolean; readonly sentry: number }> => {
  const child = Bun.spawn(["bun", SDK_LOADED, dsn], {
    env: { PATH: process.env["PATH"] ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
    started: boolean;
    sentry: number;
  };
};

/*
 * er fix 1, L3: with no DSN the server loads no part of the SDK (it cost about 180 ms at
 * every start), and `docs/release.md`'s "no reporting code starts" is true.
 */
describe("the SDK is loaded only with a DSN (er fix 1, L3)", () => {
  test("no DSN: nothing of @sentry is loaded; a DSN: it is", async () => {
    expect(await sdkLoadedWith("-")).toEqual({ started: false, sentry: 0 });
    const given = await sdkLoadedWith(recorder.dsn);
    expect(given.started).toBe(true);
    expect(given.sentry).toBeGreaterThan(0);
  });

  test("no server module imports @sentry/bun's code statically: only its types, or the call that loads it", async () => {
    const glob = new Bun.Glob("**/*.ts");
    const eager: string[] = [];
    for await (const path of glob.scan({ cwd: join(import.meta.dir, "..") })) {
      if (path.endsWith(".test.ts") || path.includes("fixtures/")) continue;
      const text = await Bun.file(join(import.meta.dir, "..", path)).text();
      // A whole statement, however many lines it spans: `import type` alone is let by.
      for (const statement of text.matchAll(
        /^\s*(?:import\s+(?!type\s)(?:[^;]*?\sfrom\s*)?|export\s(?!type\s)[^;]*?\sfrom\s*)["']@sentry\/[^"']*["']/gmu,
      ))
        eager.push(`${path}: ${statement[0].trim()}`);
    }
    expect(eager).toEqual([]);
  });
});
