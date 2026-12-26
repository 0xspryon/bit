/**
 * The one form an execution context's address is kept and compared in (design
 * `2026-12-25-execution-contexts-design.md`). Its own module, because it needs `asset.ts`,
 * which reads `observation.ts`, which carries a connection (`executionContext.ts`).
 * Browser-safe.
 */
import { assetIdentityOf, isAssetIdentityRefusal } from "./asset";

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
