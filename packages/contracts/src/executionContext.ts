/**
 * Execution contexts: what was reached *through* an in-scope asset (design
 * `2026-12-25-execution-contexts-design.md`, step 1).
 *
 * An in-scope asset can make a request on an agent's behalf, and what answers is neither an
 * asset (those need a URL) nor a node of the surface tree (a host is only ever at its root).
 * So it is a record of its own: a **context**, seen from a **vantage** — a host of the
 * surface tree, or another context — and reached by one or more **relationships**, each
 * resting on the **evidence** of observations.
 *
 * This module owns the word lists every read decodes through, and the one form an address
 * is kept in. Browser-safe.
 */
import { Schema } from "effect";

import { assetIdentityOf, isAssetIdentityRefusal } from "./asset";

/**
 * What a context is.
 *
 * - `internal_service` — something else that answers: a backend, an admin panel.
 * - `file_server` — the way in's own host, read through it (`file://`, a traversal that
 *   returns `/etc/passwd`). It never has an address.
 */
export const ExecutionContextKind = Schema.Literals([
  "internal_service",
  "file_server",
]);
export type ExecutionContextKind = typeof ExecutionContextKind.Type;

/** How a way in relates to a context. One word today; the column takes later ones. */
export const ContextRelationshipKind = Schema.Literals(["reaches"]);
export type ContextRelationshipKind = typeof ContextRelationshipKind.Type;

/**
 * What one observation shows of a relationship: something points to the context, a response
 * came from it, harm was shown there (which implies reached), or this way in did not get
 * there.
 */
export const ConnectionShows = Schema.Literals([
  "suggests",
  "reached",
  "impact",
  "not_reached",
]);
export type ConnectionShows = typeof ConnectionShows.Type;

/** Why an address could not be read. */
export interface ContextAddressRefusal {
  readonly refused: string;
}

/**
 * A context's address in the one form it is stored and compared in: `host:port`, or why it
 * cannot be read.
 *
 * The host and port are reduced exactly as a host asset's are ({@link assetIdentityOf}):
 * `normaliseHost`, the scheme's default port, an IPv6 host bracketed. `localhost` is
 * `127.0.0.1`; `::1` stays its own address. An address without a scheme is taken too, since
 * that is how bit prints one, but it then has to name its port.
 */
export const contextAddressOf = (
  raw: string,
): { readonly address: string } | ContextAddressRefusal => {
  const text = raw.trim();
  const schemed = /^[a-z][a-z0-9+.-]*:[/\\]{2}/iu.test(text);
  const how =
    "send it as host:port or as a URL, like 127.0.0.1:4310 or http://127.0.0.1:4310, or leave it out when it is not known";
  // Without a scheme no default port may be guessed: `http:` below would supply 80.
  if (!schemed && !/^[^/\\?#]*:\d+(?:[/\\?#]|$)/u.test(text))
    return { refused: `the address '${raw}' names no port; ${how}` };
  const identity = assetIdentityOf({
    kind: "host",
    url: schemed ? text : `http://${text}`,
    method: null,
  });
  if (isAssetIdentityRefusal(identity))
    return { refused: `the address '${raw}' cannot be read; ${how}` };
  return {
    address:
      identity.host === "localhost"
        ? `127.0.0.1:${String(identity.port)}`
        : identity.identity,
  };
};
