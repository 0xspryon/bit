/**
 * The one log line a server fault leaves (bug-forge C2, C1 review 3).
 *
 * The listener runs with Effect's per-request logger off (`disableLogger` in
 * `controlPlane.ts`): a line per request would bury everything else, and the live stream
 * alone makes thousands. That also silenced the one request worth a line — a route that
 * failed. A store write that hit a constraint answered a bare `500` and nothing on the
 * server said why, so the cause was only findable by re-running the write by hand.
 *
 * This middleware puts that line back for faults only. A request whose effect failed into
 * a `5xx` is logged at error level with its method, its path (no query string), its status
 * and the cause; every other request stays silent. A typed refusal a route answers (`409`,
 * `404`, …) is the route's answer, not a fault, and is not logged. A client that went away
 * is not a fault either.
 *
 * **No secrets.** The line carries the path without its query, never a header (the
 * bearer token lives there) and never a body. The cause is Effect's pretty print of the
 * failure — a `DatabaseError` prints its operation and the driver's message, never a
 * statement's parameters — and anything in it shaped like a bearer token is masked anyway,
 * so a message that quotes a header cannot carry one into the log.
 */
import { Cause, Effect, Option } from "effect";
import {
  HttpServerError,
  HttpServerRequest,
  type HttpServerResponse,
} from "effect/http";

/** Masks anything shaped like a bearer token, wherever a message quoted one. */
export const withoutSecrets = (text: string): string =>
  text.replace(/\b(Bearer)\s+[^\s"',;]+/giu, "$1 [redacted]");

/** The path a log line names: the URL without its query string or fragment. */
const pathOf = (url: string): string => url.replace(/[?#].*$/u, "");

/**
 * Whether a cause is only a client hanging up: interrupts annotated as the client's abort
 * and nothing else. Not a fault, so not logged.
 */
const onlyClientAbort = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.length > 0 &&
  cause.reasons.every(
    (reason) =>
      reason._tag === "Interrupt" &&
      reason.annotations.has(HttpServerError.ClientAbort.key),
  );

/**
 * The listener's middleware: logs a request that failed into a server error, once, with
 * what failed. The response the client gets is unchanged.
 */
export const logServerFaults = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | HttpServerRequest.HttpServerRequest
> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* Effect.onExit(app, (exit) => {
      if (exit._tag === "Success") return Effect.void;
      const [response, cause] = HttpServerError.causeResponseStripped(
        exit.cause,
      );
      if (response.status < 500) return Effect.void;
      if (Option.isNone(cause) || onlyClientAbort(cause.value)) {
        return Effect.void;
      }
      return Effect.logError(
        `${request.method} ${pathOf(request.url)} answered ${String(response.status)}: ${withoutSecrets(Cause.pretty(cause.value))}`,
      ).pipe(
        Effect.annotateLogs({
          "http.method": request.method,
          "http.url": pathOf(request.url),
          "http.status": response.status,
        }),
      );
    });
  });
