/**
 * What the control plane actually listens on, for the CLI (lan review L3, L4).
 *
 * `bit status` and `bit open` used to print the network lines from `bit.env`, which says
 * what the *next* start will bind, not what the running server bound: a `bit.env` edited
 * since, or an address that was missing at start, made them list URLs nothing answered.
 * The server now answers `GET` {@link LISTENING_PATH} with what it bound, and the route is
 * registered as **loopback only** (`networkReach.ts`), so a peer on the network does not
 * learn this machine's addresses from it. The CLI asks over loopback, like its health check.
 *
 * Plain TypeScript and no Effect, so the CLI can import it without the server.
 */

/** The route's path, under the API prefix; not part of the browser contract. */
export const LISTENING_PATH = "/api/v1/listening";

/** Why the exposed address is not listened on. */
export type MissingReason = "not-on-this-machine" | "in-use" | "failed";

export interface MissingAddress {
  readonly address: string;
  readonly reason: MissingReason;
  /** One sentence, the same in the log, `bit start` and `bit status`. */
  readonly sentence: string;
}

export interface Listening {
  readonly port: number;
  /** `BIT_HOST` as this run read it; `null` when unset. */
  readonly configured: string | null;
  /** The addresses bound right now, loopback first. */
  readonly bound: readonly string[];
  /** The configured address when it is not bound; `null` when it is, or none is set. */
  readonly missing: MissingAddress | null;
}

/** `host:port`, with an IPv6 address bracketed: `[::]:9292`, not `:::9292` (lan review n3). */
export const hostPort = (host: string, port: number): string =>
  host.includes(":") ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;

/**
 * The sentence for an exposed address bit could not bind, from the bind error's code.
 * Loopback is listened on whatever this says, and the address is tried again.
 */
export const missingAddress = (
  address: string,
  port: number,
  code: string | undefined,
  retrySeconds: number,
): MissingAddress => {
  const reason: MissingReason =
    code === "EADDRNOTAVAIL"
      ? "not-on-this-machine"
      : code === "EADDRINUSE"
        ? "in-use"
        : "failed";
  const why =
    reason === "not-on-this-machine"
      ? `BIT_HOST=${address} is not an address of this machine right now`
      : reason === "in-use"
        ? `port ${String(port)} on ${address} (BIT_HOST) is held by another program`
        : `bit could not listen on ${hostPort(address, port)} (BIT_HOST${code === undefined ? "" : `, ${code}`})`;
  return {
    address,
    reason,
    sentence: `${why}, so bit listens on loopback only (${hostPort("127.0.0.1", port)}): agents and this machine's browser keep working, and bit tries ${address} again every ${String(retrySeconds)} s.`,
  };
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The route's JSON, checked; `undefined` for anything that is not one. */
export const parseListening = (value: unknown): Listening | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const missing = record["missing"];
  const configured = record["configured"];
  if (
    typeof record["port"] !== "number" ||
    !(configured === null || typeof configured === "string") ||
    !isStringArray(record["bound"])
  )
    return undefined;
  let parsedMissing: MissingAddress | null = null;
  if (missing !== null) {
    if (typeof missing !== "object" || missing === undefined) return undefined;
    const entry = missing as Record<string, unknown>;
    if (
      typeof entry["address"] !== "string" ||
      typeof entry["sentence"] !== "string" ||
      !["not-on-this-machine", "in-use", "failed"].includes(
        String(entry["reason"]),
      )
    )
      return undefined;
    parsedMissing = {
      address: entry["address"],
      reason: entry["reason"] as MissingReason,
      sentence: entry["sentence"],
    };
  }
  return {
    port: record["port"],
    configured,
    bound: record["bound"],
    missing: parsedMissing,
  };
};
