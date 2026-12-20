/**
 * The browser's way to Rustrak: `POST /api/v1/errors`, the web SDK's `tunnel`.
 *
 * The web app does not send its error envelopes to the error server itself. It hands
 * them to bit, which forwards them. Two reasons, both from the design (§6): the browser
 * may sit on a LAN peer that cannot reach the error server (Rustrak answers over the
 * VPN, the server's host has it, a tablet may not), and a page that posts straight to a
 * third host needs that host in its CSP. Through the tunnel the page talks only to the
 * origin it came from.
 *
 * What the route checks, and nothing beyond it (home-lab threat model):
 *
 * - **a signed-in session** — the bearer is resolved through {@link BrowserSessions}
 *   exactly like the API guard does; no session → `401`. The web SDK drops a `401`
 *   quietly (Task 5), so a login that expires while the app keeps reporting does not loop;
 * - **a body of at most 1 MiB** → otherwise `413`, read no further than that;
 * - **an envelope**: the first line is a JSON object → otherwise `400`;
 * - **this server's DSN**: the envelope header's `dsn` names the same key, host, path and
 *   project as `BIT_ERROR_DSN` → otherwise `403`. The tunnel is not an open relay to any
 *   project on any error server.
 *
 * In every refusal nothing is forwarded. An accepted envelope goes on **byte for byte** to
 * the DSN's envelope URL with one header, its content type: no `Cookie`, no
 * `Authorization`, nothing else from the browser's request. Rustrak's answer comes back
 * as its status and rate-limit headers, so the SDK backs off when it is told to.
 *
 * A forward that fails (the VPN is down) answers `502` and is logged at Debug only. It is
 * never a Warning or an Error: those are reported, and a report about failing to report
 * would go through this same broken path (Review Focus 1).
 *
 * Without a DSN the route is not registered at all, so the path is a `404` like any other
 * unknown one — the web app is told `null` by `GET /api/v1/error-reporting` and never
 * starts its SDK.
 *
 * The routes are the browser's and go on the **network** registrar with the browser API
 * (`browserNetworkRoutes`, `main.ts`'s `networkRoutes`): a tablet on the LAN reports
 * through the same server it was served by. Through `extraRoutes` they would answer
 * loopback only, and a LAN browser's reports would 404.
 */
import { envelopeUrlOf, parseDsn, type ParsedDsn } from "@bit/env";
import { Effect, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ERROR_TUNNEL_PATH } from "@bit/contracts";

import { BrowserSessions } from "./browserSessions";

/** The largest envelope the tunnel reads: Sentry's own client caps an envelope near 1 MB. */
export const ERROR_TUNNEL_MAX_BYTES = 1024 * 1024;

/** How long a forward to the error server may take before it is a `502`. */
export const ERROR_TUNNEL_FORWARD_TIMEOUT_MS = 10_000;

/** The response headers from the error server the SDK acts on. */
const PASSED_BACK_HEADERS = ["x-sentry-rate-limits", "retry-after"] as const;

export interface ErrorTunnelInput {
  /** `BIT_ERROR_DSN`; `undefined` registers nothing. */
  readonly dsn: string | undefined;
  /** The forwarder; a test hands in its own. */
  readonly fetch?: typeof fetch;
}

const status = (code: number) => HttpServerResponse.empty({ status: code });

const bearerOf = (authorization: string | undefined): string | undefined => {
  if (authorization === undefined) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(authorization);
  return match?.[1];
};

/** Two DSNs name the same project on the same server with the same key. */
const sameDsn = (a: ParsedDsn, b: ParsedDsn): boolean =>
  a.protocol === b.protocol &&
  a.host === b.host &&
  a.pathPrefix === b.pathPrefix &&
  a.projectId === b.projectId &&
  a.publicKey === b.publicKey;

type Read =
  | { readonly _tag: "body"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly _tag: "tooLarge" }
  | { readonly _tag: "broken" };

/**
 * The body, read no further than {@link ERROR_TUNNEL_MAX_BYTES} plus one chunk. A
 * declared length past the cap is refused before a byte is read.
 */
const readCapped = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Read> => {
  const declared = Number(request.headers["content-length"] ?? Number.NaN);
  if (Number.isFinite(declared) && declared > ERROR_TUNNEL_MAX_BYTES) {
    return Effect.succeed({ _tag: "tooLarge" });
  }
  const chunks: Uint8Array[] = [];
  let read = 0;
  return request.stream.pipe(
    Stream.takeWhile((chunk) => {
      read += chunk.length;
      chunks.push(chunk);
      return read <= ERROR_TUNNEL_MAX_BYTES;
    }),
    Stream.runDrain,
    Effect.map((): Read => {
      if (read > ERROR_TUNNEL_MAX_BYTES) return { _tag: "tooLarge" };
      const bytes = new Uint8Array(read);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      return { _tag: "body", bytes };
    }),
    Effect.catch(() => Effect.succeed<Read>({ _tag: "broken" })),
  );
};

/** The envelope header (its first line) as an object, or `undefined` if it is not one. */
export const envelopeHeaderOf = (
  bytes: Uint8Array,
): Record<string, unknown> | undefined => {
  const newline = bytes.indexOf(0x0a);
  const first = bytes.subarray(0, newline === -1 ? bytes.length : newline);
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(first),
    );
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * `POST /api/v1/errors` on the ambient router, or nothing without a DSN.
 *
 * Needs {@link BrowserSessions}: `main.ts` provides the same instance as the browser
 * API's (`browserNetworkRoutes`), so a session opened there is one here.
 */
export const errorTunnelRoutes = (
  input: ErrorTunnelInput,
): Layer.Layer<never, never, HttpRouter.HttpRouter | BrowserSessions> => {
  const configured =
    input.dsn === undefined ? undefined : parseDsn(input.dsn.trim());
  if (configured === undefined) return Layer.empty;
  const forward = input.fetch ?? fetch;
  const target = envelopeUrlOf(configured);
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const sessions = yield* BrowserSessions;
      yield* router.add(
        "POST",
        ERROR_TUNNEL_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const token = bearerOf(request.headers["authorization"]);
          const lookup =
            token === undefined ? undefined : yield* sessions.resolve(token);
          if (lookup?._tag !== "Active") {
            yield* Effect.logDebug("error tunnel: no session, refused");
            return status(401);
          }
          const read = yield* readCapped(request);
          if (read._tag === "tooLarge") return status(413);
          if (read._tag === "broken") return status(400);
          const header = envelopeHeaderOf(read.bytes);
          if (header === undefined) return status(400);
          const named =
            typeof header["dsn"] === "string"
              ? parseDsn(header["dsn"])
              : undefined;
          if (named === undefined || !sameDsn(named, configured)) {
            return status(403);
          }
          const answered = yield* Effect.tryPromise(() =>
            forward(target, {
              method: "POST",
              headers: { "content-type": "application/x-sentry-envelope" },
              body: read.bytes,
              signal: AbortSignal.timeout(ERROR_TUNNEL_FORWARD_TIMEOUT_MS),
            }),
          ).pipe(Effect.option);
          if (Option.isNone(answered)) {
            yield* Effect.logDebug(
              "error tunnel: the error server did not answer",
            );
            return status(502);
          }
          const response = answered.value;
          // The body is drained so the connection is released; what it says is not passed on.
          yield* Effect.promise(() => response.arrayBuffer().catch(() => null));
          const headers: Record<string, string> = {};
          for (const name of PASSED_BACK_HEADERS) {
            const value = response.headers.get(name);
            if (value !== null) headers[name] = value;
          }
          return HttpServerResponse.empty({
            status: response.status,
            headers,
          });
        }),
      );
    }),
  );
};
