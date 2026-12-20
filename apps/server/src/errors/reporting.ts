/**
 * Error reporting to the operator's Rustrak (release design §6, error-reporting plan Task 2).
 *
 * With `BIT_ERROR_DSN` set, `main.ts` starts the Sentry SDK first thing, before the layer
 * graph, and every error this server meets is sent to that DSN with everything about it.
 * Unset, {@link initErrorReporting} returns `undefined`, no SDK is started and nothing is
 * ever sent: that is how dev, test and delegate runs stay out of Rustrak.
 *
 * ## Where the errors come from
 *
 * - **Effect logs.** bit's failures mostly never become exceptions: Effect catches them and
 *   the code logs them. {@link reportingLogger} is one more Effect logger beside the
 *   console's, and it forwards every log at **Warning and above that carries a failure**:
 *   a non-empty cause, an `Error` among the message's parts, or a `Cause` or `Error` as a
 *   field of a record among them — the shape most of bit's log sites use,
 *   `Effect.logError("…", { targetId, cause })`. Fatal → `fatal`, Error → `error`, Warning →
 *   `warning`. A log with no failure is an operator notice, not an error, and stays local.
 * - **Uncaught exceptions and unhandled rejections** outside Effect: the SDK's own handlers.
 * - **A request that answered 5xx** (`http/serverFaults.ts`): logged at Error with its
 *   cause handed over through {@link ReportedCause}, and `method`/`path` annotations.
 *
 * ## What an event carries
 *
 * The log message; the exception from the squashed cause, with its stack and `cause` chain;
 * `extra.cause`, the whole pretty cause; a tagged error's own fields in `contexts.error`;
 * string annotations and string record fields as tags; everything else, and the log
 * spans, in `contexts.bit`. **Everything about the error is sent** (operator, 2026-12-18):
 * engagement data is throwaway test data and nothing is scrubbed — with one exception,
 * the orchestrator's call: **the process environment is never attached**. It can hold the
 * operator's harness logins and has nothing to do with bit's errors; no integration that
 * reads it is installed, and {@link beforeSend} drops any `env` context or extra all the
 * same.
 *
 * **Every string is cut at {@link CUT_AT_BYTES}** (200 KB) with a note of its size, so a
 * five-megabyte response body quoted in a cause cannot make Rustrak refuse the event.
 *
 * ## When Rustrak cannot be reached (the VPN is down)
 *
 * Nothing waits on it: a log hands the SDK an event and returns, the SDK sends in the
 * background, and shutdown waits at most two seconds (`close(2000)` in `main.ts`). The
 * SDK's own send failure goes to `console.warn` — **never** through the Effect logger,
 * which would report the failure to report, fail again, and loop.
 */
import type * as SentryBun from "@sentry/bun";
import { Cause, Layer, Logger, References, type LogLevel } from "effect";

import { ReportedCause } from "./reportedCause";

/** The longest a string in an event may be, in bytes of UTF-8. */
export const CUT_AT_BYTES = 200 * 1024;

/** A tag value longer than this goes into `contexts.bit` instead (Sentry's tag limit). */
const TAG_MAX_CHARS = 200;

/** The Sentry level a log level reports as; `undefined` below Warning. */
export type ReportedLevel = "fatal" | "error" | "warning";

/** One log that carries a failure, as the logger hands it to the reporter. */
export interface ReportedLog {
  readonly level: ReportedLevel;
  /** The log's text parts, joined. */
  readonly message: string;
  /** Every failure the log carried, as one cause. Never empty. */
  readonly cause: Cause.Cause<unknown>;
  /** The fiber's log annotations (`Effect.annotateLogs`). */
  readonly annotations: Readonly<Record<string, unknown>>;
  /** The fields of the record parts of the message, the failures among them taken out. */
  readonly fields: Readonly<Record<string, unknown>>;
  /** The open log spans, as milliseconds since each began. */
  readonly spans: Readonly<Record<string, number>>;
}

/** A cron check-in, as `Sentry.captureCheckIn` takes it. */
export interface CheckIn {
  readonly monitorSlug: string;
  /** A heartbeat check-in: one per window, never `in_progress`. */
  readonly status: "ok" | "error";
}

/** The monitor a check-in creates or updates (Rustrak upserts from the first one). */
export interface MonitorConfig {
  readonly schedule: {
    readonly type: "interval";
    readonly value: number;
    readonly unit: "minute";
  };
  readonly checkinMargin: number;
  readonly maxRuntime: number;
}

export interface ErrorReporter {
  readonly release: string;
  readonly environment: string;
  /** Reports one log. Returns at once; the send happens in the background. */
  readonly captureLog: (entry: ReportedLog) => void;
  /** Sends one check-in. Returns at once. */
  readonly checkIn: (checkIn: CheckIn, monitor: MonitorConfig) => void;
  /** Waits for what is queued to be sent, at most `ms`; `false` when it was not. */
  readonly flush: (ms: number) => Promise<boolean>;
  /** Sends what is queued, at most `ms`, and stops the SDK. */
  readonly close: (ms: number) => Promise<void>;
}

/** `bit@<version>`, or `bit@source` from source. */
export const releaseOf = (version: string | undefined): string =>
  `bit@${version ?? "source"}`;

export { ReportedCause };

const LEVELS: Partial<Record<LogLevel.LogLevel, ReportedLevel>> = {
  Fatal: "fatal",
  Error: "error",
  Warn: "warning",
};

/** The record fields a log site hands its failure over in. */
const FAILURE_KEYS = new Set(["cause", "error", "failure"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Error) &&
  !Cause.isCause(value);

/**
 * What one log carries, or `undefined` when it is below Warning or carries no failure.
 * Exported for the tests; the logger is its only caller.
 */
export const reportedLogOf = (options: {
  readonly message: unknown;
  readonly logLevel: LogLevel.LogLevel;
  readonly cause: Cause.Cause<unknown>;
  readonly date: Date;
  readonly annotations: Readonly<Record<string, unknown>>;
  readonly spans: ReadonlyArray<readonly [string, number]>;
  readonly handedCause?: Cause.Cause<unknown> | undefined;
}): ReportedLog | undefined => {
  const level = LEVELS[options.logLevel];
  if (level === undefined) return undefined;
  const reasons: Cause.Reason<unknown>[] = [...options.cause.reasons];
  if (options.handedCause !== undefined)
    reasons.push(...options.handedCause.reasons);
  const text: string[] = [];
  const fields: Record<string, unknown> = {};
  const parts = Array.isArray(options.message)
    ? (options.message as readonly unknown[])
    : [options.message];
  parts.forEach((part, index) => {
    if (typeof part === "string") {
      text.push(part);
    } else if (part instanceof Error) {
      reasons.push(...Cause.die(part).reasons);
    } else if (Cause.isCause(part)) {
      reasons.push(...part.reasons);
    } else if (isRecord(part)) {
      for (const [key, value] of Object.entries(part)) {
        if (Cause.isCause(value)) reasons.push(...value.reasons);
        else if (value instanceof Error)
          reasons.push(...Cause.die(value).reasons);
        // A typed failure that is not an `Error` (a plain tagged object), handed over
        // under the name bit's log sites give one.
        else if (
          FAILURE_KEYS.has(key) &&
          typeof value === "object" &&
          value !== null
        )
          reasons.push(...Cause.fail(value).reasons);
        else fields[key] = value;
      }
    } else if (part !== undefined) {
      fields[`part${String(index)}`] = part;
    }
  });
  if (reasons.length === 0) return undefined;
  const now = options.date.getTime();
  const spans: Record<string, number> = {};
  for (const [label, start] of options.spans) spans[label] = now - start;
  return {
    level,
    message: text.join(" "),
    cause: Cause.fromReasons(reasons),
    annotations: options.annotations,
    fields,
    spans,
  };
};

/**
 * The Effect logger that hands every Warning-and-above log carrying a failure to the
 * reporter. Never throws into the logging fiber: a log that cannot be built into an event is
 * said on `console.warn`.
 */
export const reportingLogger = (
  reporter: ErrorReporter,
): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    try {
      const entry = reportedLogOf({
        message: options.message,
        logLevel: options.logLevel,
        cause: options.cause,
        date: options.date,
        annotations: options.fiber.getRef(References.CurrentLogAnnotations),
        spans: options.fiber.getRef(References.CurrentLogSpans),
        handedCause: options.fiber.getRef(ReportedCause),
      });
      if (entry !== undefined) reporter.captureLog(entry);
    } catch (error) {
      console.warn("bit: an error could not be reported:", error);
    }
  });

/**
 * The logger, added beside the ones already installed; nothing at all when reporting is
 * off.
 */
export const reportingLayer = (
  reporter: ErrorReporter | undefined,
): Layer.Layer<never> =>
  reporter === undefined
    ? Layer.empty
    : Logger.layer([reportingLogger(reporter)], { mergeWithExisting: true });

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `text` cut to {@link CUT_AT_BYTES} of UTF-8, with a note of its whole size. */
export const cutString = (text: string): string => {
  // A string this short cannot be over the bound, whatever its characters.
  if (text.length * 3 <= CUT_AT_BYTES) return text;
  const bytes = encoder.encode(text);
  if (bytes.length <= CUT_AT_BYTES) return text;
  // `fatal: false` drops a character cut in half at the end.
  const head = decoder
    .decode(bytes.subarray(0, CUT_AT_BYTES))
    .replace(/\uFFFD$/u, "");
  return `${head}[cut at 200 KB of ${String(bytes.length)} bytes]`;
};

/** Every string in `value`, keys included, cut; arrays and plain objects walked. */
export const cutStrings = <T>(value: T, seen = new WeakSet<object>()): T => {
  if (typeof value === "string") return cutString(value) as T;
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      value[i] = cutStrings(value[i] as unknown, seen);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const cutKey = cutString(key);
    const cut = cutStrings(record[key], seen);
    if (cutKey !== key) delete record[key];
    record[cutKey] = cut;
  }
  return value;
};

/**
 * The last word on every event the SDK sends: no process environment, however it got
 * there, and no string over the bound.
 */
export const beforeSend = <E extends SentryBun.Event>(event: E): E => {
  if (event.contexts !== undefined) {
    delete event.contexts["env"];
  }
  if (event.extra !== undefined) {
    delete event.extra["env"];
  }
  return cutStrings(event);
};

/** The fields of a tagged error worth a context of their own: its own, but the stack. */
const errorFields = (error: unknown): Record<string, unknown> | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (key === "stack") continue;
    fields[key] = Cause.isCause(value) ? Cause.pretty(value) : value;
  }
  const tag = (error as { _tag?: unknown })._tag;
  if (typeof tag === "string") fields["_tag"] = tag;
  return Object.keys(fields).length === 0 ? undefined : fields;
};

/** The squashed cause as an `Error`, so the event has an exception with a stack. */
const exceptionOf = (entry: ReportedLog): Error => {
  const squashed = Cause.squash(entry.cause);
  if (squashed instanceof Error) return squashed;
  const tag =
    typeof squashed === "object" && squashed !== null
      ? (squashed as { _tag?: unknown })._tag
      : undefined;
  const error = new Error(
    typeof squashed === "string"
      ? squashed
      : entry.message === ""
        ? String(squashed)
        : entry.message,
  );
  error.name = typeof tag === "string" ? tag : "EffectFailure";
  return error;
};

/** Splits values into string tags and the rest. */
const tagsAndRest = (
  values: Readonly<Record<string, unknown>>,
): {
  readonly tags: Record<string, string>;
  readonly rest: Record<string, unknown>;
} => {
  const tags: Record<string, string> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (
      (typeof value === "string" && value.length <= TAG_MAX_CHARS) ||
      typeof value === "number" ||
      typeof value === "boolean"
    )
      tags[key] = String(value);
    else rest[key] = value;
  }
  return { tags, rest };
};

/** How often a failed send is said on the console while Rustrak stays unreachable. */
const SEND_FAILURE_NOTICE_MS = 10 * 60 * 1000;

export interface InitErrorReportingInput {
  readonly dsn: string | undefined;
  readonly release: string;
  readonly environment: string;
  /**
   * Whether the SDK's uncaught-exception and unhandled-rejection handlers are installed.
   * `true` in the server; a test in the suite's own process passes `false`, since those
   * handlers end the process.
   */
  readonly processHandlers?: boolean;
}

/**
 * Starts the SDK and returns the reporter, or `undefined` with no DSN: nothing is started
 * and nothing will ever be sent.
 *
 * **The SDK is loaded here, and only with a DSN** (er fix 1, L3): `@sentry/bun` is
 * imported by this call, never by this module, so a server without `BIT_ERROR_DSN` does
 * not pay for loading it (about 180 ms at every start, measured in review 1) and runs no
 * reporting code at all.
 */
export const initErrorReporting = async (
  input: InitErrorReportingInput,
): Promise<ErrorReporter | undefined> => {
  if (input.dsn === undefined || input.dsn === "") return undefined;
  const Sentry = await import("@sentry/bun");
  let lastNotice = 0;
  const sendFailed = (reason: unknown) => {
    const now = Date.now();
    if (now - lastNotice < SEND_FAILURE_NOTICE_MS) return;
    lastNotice = now;
    // The console, never the Effect logger: a report of the failure to report would fail
    // the same way and loop.
    console.warn(
      `bit: an error report could not be sent to ${input.environment === "" ? "the error server" : `the error server (${input.environment})`}; errors are not reported until it answers: ${reason instanceof Error ? reason.message : String(reason)}`,
    );
  };
  const client = Sentry.initWithoutDefaultIntegrations({
    dsn: input.dsn,
    release: input.release,
    environment: input.environment,
    // No tracing, no instrumentation of Bun.serve or fetch: errors only (release design,
    // non-goals). OpenTelemetry is not set up unless asked for, and nothing here asks.
    enableRuntimeChannelInjection: false,
    sendClientReports: false,
    // "Send everything" (operator): deep context objects as they are.
    normalizeDepth: 10,
    integrations: [
      Sentry.linkedErrorsIntegration({ limit: 10 }),
      Sentry.functionToStringIntegration(),
      Sentry.nodeContextIntegration(),
      ...(input.processHandlers === false
        ? []
        : [
            Sentry.onUncaughtExceptionIntegration(),
            Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
          ]),
    ],
    beforeSend: (event) => beforeSend(event),
    transport: (options) => {
      const base = Sentry.makeFetchTransport(options);
      return {
        ...base,
        send: (envelope) =>
          base.send(envelope).then(
            (response) => {
              if (
                response.statusCode !== undefined &&
                response.statusCode >= 400
              )
                sendFailed(`answered ${String(response.statusCode)}`);
              return response;
            },
            (reason: unknown) => {
              sendFailed(reason);
              throw reason;
            },
          ),
      };
    },
  });

  const captureLog = (entry: ReportedLog) => {
    const exception = exceptionOf(entry);
    const annotations = tagsAndRest(entry.annotations);
    const fields = tagsAndRest(entry.fields);
    Sentry.withScope((scope) => {
      scope.setLevel(entry.level);
      scope.setTags({ ...fields.tags, ...annotations.tags });
      scope.setContext("bit", {
        annotations: annotations.rest,
        fields: fields.rest,
        spans: entry.spans,
      });
      const tagged = errorFields(exception);
      if (tagged !== undefined) scope.setContext("error", tagged);
      scope.setExtra("cause", Cause.pretty(entry.cause));
      if (entry.message !== "") scope.setExtra("log", entry.message);
      scope.addEventProcessor((event) => {
        if (entry.message !== "") event.message ??= entry.message;
        // A tagged error with no message of its own (most of bit's: their sentence is in
        // `detail`) is titled by its fields, so the issue list says what failed.
        const primary = event.exception?.values?.at(-1);
        if (
          primary !== undefined &&
          (primary.value === undefined || primary.value === "") &&
          tagged !== undefined
        ) {
          primary.value = JSON.stringify(
            Object.fromEntries(
              Object.entries(tagged).filter(([key]) => key !== "_tag"),
            ),
          );
        }
        return event;
      });
      scope.captureException(exception);
    });
  };

  return {
    release: input.release,
    environment: input.environment,
    captureLog,
    checkIn: (checkIn, monitor) => {
      Sentry.captureCheckIn(
        { monitorSlug: checkIn.monitorSlug, status: checkIn.status },
        monitor,
      );
    },
    flush: async (ms) => (client === undefined ? true : await client.flush(ms)),
    close: async (ms) => {
      await (client === undefined ? Promise.resolve(true) : client.close(ms));
    },
  };
};
