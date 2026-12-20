/**
 * The web app's error reporting (release design §6, plan Task 5).
 *
 * Off until the server says otherwise: after a sign-in (or a restored session) the app asks
 * `GET /api/v1/error-reporting`, and only a DSN there starts the SDK. Without
 * `BIT_ERROR_DSN` the answer is `null` and nothing here ever runs — no SDK, no listener,
 * no request.
 *
 * **Everything goes through bit's own server**, `POST /api/v1/errors` (the SDK's
 * `tunnel`), never straight to the error server: a tablet on the LAN may not reach Rustrak
 * over the VPN, and the page would need a third host in its CSP. The tunnel wants the
 * session's bearer, so the transport here is the SDK's `createTransport` over a `fetch`
 * that reads the token **when it sends**, not when the SDK starts: a later sign-in in this
 * tab must not leave reports going out under the old session's token.
 *
 * A tunnel answer that is not a success — `401` from a session that has run out, `413`,
 * `502` from an error server that is down — is handed back to the SDK as a status and
 * nothing else. The SDK drops the envelope (a debug-build log at most), so nothing is shown
 * to the operator and nothing is reported about failing to report: no loop
 * (Review Focus 4).
 *
 * What is sent is everything the SDK collects about an error ("send everything about the
 * error" is the operator's rule), minus release-health sessions: a page load is not an
 * error, and a session envelope per load would be noise on the error server.
 */
import type * as Sentry from "@sentry/svelte";
import { ERROR_TUNNEL_PATH, type ErrorReportingConfig } from "@bit/contracts";

/** The part of the Sentry SDK used here, so a test can stand in for it. */
export interface ReportingSdk {
  readonly init: (options: Sentry.BrowserOptions) => unknown;
  readonly createTransport: typeof Sentry.createTransport;
  readonly withScope: typeof Sentry.withScope;
  readonly captureException: typeof Sentry.captureException;
}

/** Where the request that failed went, as the operator's screen saw it. */
export interface FailedRequest {
  readonly method: string;
  readonly path: string;
}

export interface ErrorReporting {
  /**
   * Starts the SDK, once: a second call (a sign-out and sign-in in the same tab) changes
   * nothing, since the token is read at send time and the config is the server's.
   */
  readonly start: (
    config: ErrorReportingConfig,
    token: () => string | undefined,
    serverUrl?: string,
  ) => void;
  /** Reports a failed API call the operator was shown. Nothing before {@link start}. */
  readonly reportApiFailure: (error: unknown, request: FailedRequest) => void;
  /** Reports an error SvelteKit caught. Nothing before {@link start}. */
  readonly reportUnexpected: (
    error: unknown,
    context: Readonly<Record<string, string | number>>,
  ) => void;
  readonly started: () => boolean;
}

/** An error value as an `Error`, so the event has a type, a value and a stack. */
const asError = (error: unknown): Error => {
  if (error instanceof Error) return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string"
  ) {
    const named = new Error(JSON.stringify(error));
    named.name = error._tag;
    return named;
  }
  return new Error(typeof error === "string" ? error : JSON.stringify(error));
};

/** Error reporting over the given SDK. The app uses the one over the real SDK below. */
export const errorReportingWith = (sdk: ReportingSdk): ErrorReporting => {
  let started = false;

  const start: ErrorReporting["start"] = (config, token, serverUrl = "") => {
    if (started) return;
    started = true;
    const tunnel = `${serverUrl}${ERROR_TUNNEL_PATH}`;
    sdk.init({
      dsn: config.dsn,
      release: config.release,
      environment: config.environment,
      tunnel,
      sendClientReports: false,
      integrations: (defaults) =>
        defaults.filter((integration) => integration.name !== "BrowserSession"),
      transport: (options) =>
        sdk.createTransport(options, async (request) => {
          const bearer = token();
          // Signed out: there is no session to send under, and the tunnel would say 401.
          if (bearer === undefined) return {};
          // The headers the SDK acts on are passed back: it backs off when told to.
          const response = await fetch(options.url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bearer}`,
              "content-type": "text/plain;charset=UTF-8",
            },
            body: request.body as BodyInit,
            keepalive: true,
          });
          return {
            statusCode: response.status,
            headers: {
              "x-sentry-rate-limits": response.headers.get(
                "x-sentry-rate-limits",
              ),
              "retry-after": response.headers.get("retry-after"),
            },
          };
        }),
    });
  };

  const reportApiFailure: ErrorReporting["reportApiFailure"] = (
    error,
    request,
  ) => {
    if (!started) return;
    sdk.withScope((scope) => {
      scope.setTag("source", "api");
      scope.setTag("method", request.method);
      scope.setTag("path", request.path);
      scope.setContext("request", { ...request });
      sdk.captureException(asError(error));
    });
  };

  const reportUnexpected: ErrorReporting["reportUnexpected"] = (
    error,
    context,
  ) => {
    if (!started) return;
    sdk.withScope((scope) => {
      scope.setTag("source", "sveltekit");
      scope.setContext("sveltekit", { ...context });
      sdk.captureException(asError(error));
    });
  };

  return {
    start,
    reportApiFailure,
    reportUnexpected,
    started: () => started,
  };
};

/**
 * The app's reporting over the real SDK, **loaded only when the server gives a DSN** (er
 * fix 1, L3): `@sentry/svelte` is its own chunk, fetched by the first start, so a tab of
 * a server without `BIT_ERROR_DSN` never downloads or runs any of it. An error in the
 * moment the chunk takes to arrive is not reported, as one before the start never was.
 */
let reporting: ErrorReporting | undefined;
let loading: Promise<void> | undefined;

export const startErrorReporting: ErrorReporting["start"] = (
  config,
  token,
  serverUrl,
) => {
  loading ??= import("@sentry/svelte").then(
    (sdk) => {
      reporting = errorReportingWith({
        init: sdk.init,
        createTransport: sdk.createTransport,
        withScope: sdk.withScope,
        captureException: sdk.captureException,
      });
      reporting.start(config, token, serverUrl);
    },
    // A chunk that will not load (the server went away mid-start) leaves reporting off;
    // the next sign-in in this tab tries again.
    () => {
      loading = undefined;
    },
  );
};
export const reportApiFailure: ErrorReporting["reportApiFailure"] = (
  error,
  request,
) => {
  reporting?.reportApiFailure(error, request);
};
export const reportUnexpected: ErrorReporting["reportUnexpected"] = (
  error,
  context,
) => {
  reporting?.reportUnexpected(error, context);
};
