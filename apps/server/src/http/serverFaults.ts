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
 * **One line** (bug-forge C2 fix 1, L1): the method, the path, the status and the cause
 * chain's tags and messages, `DatabaseError: transaction failed: UniqueViolation ←
 * SqlError: Failed to execute statement ← SQLiteError: UNIQUE constraint failed:
 * events.sequence`, each message flattened onto the line and cut at a bound. Effect's
 * pretty print — three nested stacks and an annotations block, about fifty lines for one
 * constraint — is kept as one separate entry at debug level, cut at a bound too, which the
 * default logger does not print.
 *
 * **No secrets.** The line carries the path without its query, never a header (the
 * bearer token lives there) and never a body. A `DatabaseError` says its operation and the
 * driver's message, never a statement's parameters, and anything shaped like a bearer token
 * is masked anyway, so a message that quotes a header cannot carry one into the log.
 *
 * **The error reporter gets the whole cause** (release design §6): handed over through
 * `ReportedCause` rather than as a log argument, which the console would print in full,
 * with `method` and `path` annotations. The masking above is the console's; the operator
 * asked for everything about an error to reach Rustrak.
 */
import { Cause, Effect, Option } from "effect";
import {
  HttpServerError,
  HttpServerRequest,
  type HttpServerResponse,
} from "effect/http";

import { ReportedCause } from "../errors/reportedCause";

/** Masks anything shaped like a bearer token, wherever a message quoted one. */
export const withoutSecrets = (text: string): string =>
  text.replace(/\b(Bearer)\s+[^\s"',;)\]}]+/giu, "$1 [redacted]");

/** The path a log line names: the URL without its query string or fragment. */
const pathOf = (url: string): string => url.replace(/[?#].*$/u, "");

/** The longest any one message on the line may be, and the line's cause part in all. */
const MESSAGE_BOUND = 300;
const LINE_BOUND = 1_200;
/** How deep a chain of `cause`s is followed, and how long the debug entry may be. */
const CHAIN_DEPTH = 6;
const DEBUG_BOUND = 8_000;

/** `text` on one line, cut at `bound` with an ellipsis. */
const oneLine = (text: string, bound: number): string => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= bound ? flat : `${flat.slice(0, bound - 1)}…`;
};

/** What an error is called: its tag, else its name, else what it is. */
const nameOf = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return typeof error;
  const tag = (error as { _tag?: unknown })._tag;
  if (typeof tag === "string" && tag !== "") return tag;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" && name !== "" ? name : "Error";
};

const messageOf = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" ? message : "";
  }
  return String(error);
};

/**
 * One error and the `cause`s under it as one line: `Tag: message ← Tag: message`. A link
 * whose message repeats the one above it says only its tag; the chain stops at
 * {@link CHAIN_DEPTH} or at a cycle.
 */
export const errorChainLine = (error: unknown): string => {
  const links: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let above = "";
  while (
    current !== undefined &&
    current !== null &&
    links.length < CHAIN_DEPTH
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    const message = oneLine(messageOf(current), MESSAGE_BOUND);
    const name = nameOf(current);
    links.push(
      message === "" || message === above ? name : `${name}: ${message}`,
    );
    above = message;
    current =
      typeof current === "object"
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return links.join(" \u2190 ");
};

/** A whole cause as one line: each of its reasons' chains, `; `-separated. */
export const causeLine = (cause: Cause.Cause<unknown>): string =>
  oneLine(
    cause.reasons
      .map((reason) =>
        reason._tag === "Fail"
          ? errorChainLine(reason.error)
          : reason._tag === "Die"
            ? errorChainLine(reason.defect)
            : "interrupted",
      )
      .join("; "),
    LINE_BOUND,
  );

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
      const path = pathOf(request.url);
      const said = `${request.method} ${path} answered ${String(response.status)}`;
      return Effect.logError(
        `${said}: ${withoutSecrets(causeLine(cause.value))}`,
      ).pipe(
        // The whole cause to the error reporter (release design §6), handed over rather
        // than logged so the console keeps its one line; method and path as tags.
        Effect.provideService(ReportedCause, cause.value),
        Effect.annotateLogs({ method: request.method, path }),
        Effect.andThen(
          Effect.logDebug(
            `${said}, in full: ${withoutSecrets(Cause.pretty(cause.value)).slice(0, DEBUG_BOUND)}`,
          ),
        ),
      );
    });
  });
