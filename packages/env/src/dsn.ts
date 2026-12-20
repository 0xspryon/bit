/**
 * A Sentry-protocol DSN, the form `BIT_ERROR_DSN` takes (release design §6):
 * `https://<public key>@<host>[:<port>][/<path>]/<project id>`.
 *
 * Read here rather than by the Sentry SDK because two parts of bit need its pieces: the
 * loader, which refuses a DSN with no key or no project id at startup instead of letting
 * the SDK drop every event quietly, and the browser tunnel (`apps/server/src/http/
 * errorTunnel.ts`), which forwards an envelope to the DSN's own envelope endpoint.
 */
export interface ParsedDsn {
  /** `https:` or `http:`. */
  readonly protocol: string;
  /** The public key, the URL's user part. */
  readonly publicKey: string;
  /** Host, with `:port` when the DSN names one. */
  readonly host: string;
  /** What sits between the host and the project id, without a trailing slash; usually `""`. */
  readonly pathPrefix: string;
  readonly projectId: string;
}

/** The DSN's parts, or `undefined` when it is not one (no key, no numeric project id, …). */
export const parseDsn = (raw: string): ParsedDsn | undefined => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username === "" || url.host === "") return undefined;
  if (url.search !== "" || url.hash !== "") return undefined;
  const segments = url.pathname.split("/").filter((part) => part !== "");
  const projectId = segments.at(-1);
  if (projectId === undefined || !/^\d+$/u.test(projectId)) return undefined;
  const prefix = segments.slice(0, -1).join("/");
  return {
    protocol: url.protocol,
    publicKey: decodeURIComponent(url.username),
    host: url.host,
    pathPrefix: prefix === "" ? "" : `/${prefix}`,
    projectId,
  };
};

/**
 * Where an envelope for this DSN is posted: `<protocol>//<host><path>/api/<project>/envelope/`
 * with the key as `sentry_key`, as the Sentry SDKs build it.
 */
export const envelopeUrlOf = (dsn: ParsedDsn): string =>
  `${dsn.protocol}//${dsn.host}${dsn.pathPrefix}/api/${dsn.projectId}/envelope/?sentry_key=${encodeURIComponent(dsn.publicKey)}`;
