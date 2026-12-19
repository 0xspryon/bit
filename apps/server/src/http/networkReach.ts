/**
 * Which requests a peer on the network may make (round "lan").
 *
 * The control plane listens on loopback unless `BIT_HOST` says otherwise (`@bit/env`'s
 * catalogue). When it says otherwise, the operator's tablet reaches the **web app, the
 * browser API and health** — and nothing else. Everything an agent calls (the eight MCP
 * endpoints today) answers loopback peers only, whatever `BIT_HOST` says: the agents run on
 * this machine, their URLs are `http://127.0.0.1:<port>/…`, and a bearer minted for one of
 * them is not something a device on the home network should get to try.
 *
 * ## Allowed by name, refused by default
 *
 * The rule is not "refuse the MCP paths". It is the opposite: a non-loopback peer reaches a
 * request only when it is one of
 *
 * - an endpoint the browser contract declares (`BitApi` in `@bit/contracts`), method and
 *   path both — the set is read from the contract itself, so a browser endpoint added there
 *   is reachable with no edit here;
 * - `GET /api/v1/health`;
 * - a `GET` or `HEAD` outside `/api` — the web app's files and its client-side routes.
 *
 * Anything else — an MCP endpoint, or a route somebody adds tomorrow for a harness hook — is
 * refused before it reaches the router, because it is on no list. That is what makes the
 * guard apply "by default, not per route": a new agent-facing route under `/api` needs no
 * guard of its own, and the one way to expose a route to the network is to declare it in
 * the browser contract, where a reviewer sees it as browser API.
 *
 * A refused request gets a bare `404`, the answer for a path that does not exist: a peer on
 * the network learns nothing about which agent endpoints there are.
 *
 * Matching is on the request's own path as sent. A path whose raw form differs from the
 * URL parser's (dot segments, a backslash) is refused for a network peer rather than
 * guessed at, so the guard and the router can never disagree about which route a request
 * names.
 */
import { API_PREFIX, BitApi, apiPath } from "@bit/contracts";

/** The health route's path; `controlPlane.ts` registers it. */
const HEALTH_PATH = apiPath("health");

/**
 * Each request's peer address, as the listener saw it, for a handler that needs it (the
 * login slow-down, `browserSessions.ts`). Keyed by the web `Request` the listener was
 * handed, which `effect/http` keeps as the server request's `source`; weak, so an entry
 * goes with its request.
 */
const peers = new WeakMap<Request, string>();

export const rememberPeer = (
  request: Request,
  address: string | undefined,
): void => {
  if (address !== undefined) peers.set(request, address);
};

/** The peer address the listener saw for `request`; `undefined` when it saw none. */
export const peerOf = (request: Request): string | undefined =>
  peers.get(request);

/** Whether `address` (as `Bun.Server.requestIP` reports it) is this machine's loopback. */
export const isLoopbackAddress = (address: string | undefined): boolean => {
  if (address === undefined) return false;
  const lower = address.toLowerCase();
  if (lower === "::1") return true;
  const v4 = lower.startsWith("::ffff:")
    ? lower.slice("::ffff:".length)
    : lower;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(v4);
};

interface Template {
  readonly method: string;
  readonly segments: readonly string[];
}

const splitPath = (path: string): readonly string[] =>
  path.split("/").filter((segment) => segment !== "");

/** Every endpoint the browser contract declares, as method and path segments. */
const browserEndpoints = (): readonly Template[] => {
  const templates: Template[] = [];
  for (const group of Object.values(BitApi.groups)) {
    for (const endpoint of Object.values(group.endpoints)) {
      templates.push({
        method: endpoint.method.toUpperCase(),
        segments: splitPath(endpoint.path),
      });
    }
  }
  return templates;
};

const BROWSER_ENDPOINTS = browserEndpoints();

const matches = (
  template: Template,
  method: string,
  segments: readonly string[],
) =>
  (template.method === method ||
    (method === "HEAD" && template.method === "GET")) &&
  template.segments.length === segments.length &&
  template.segments.every(
    (part, index) => part.startsWith(":") || part === segments[index],
  );

/** The path part of a request target exactly as sent, before any normalising. */
const rawPathOf = (url: string): string | undefined => {
  const start = url.startsWith("/")
    ? 0
    : url.indexOf("/", url.indexOf("//") + 2);
  if (start === -1) return undefined;
  const rest = url.slice(start);
  const end = rest.search(/[?#]/u);
  return end === -1 ? rest : rest.slice(0, end);
};

/**
 * Whether a peer that is **not** on loopback may make this request. Loopback peers are not
 * asked: they reach everything.
 */
export const reachableFromNetwork = (method: string, url: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://bit.invalid");
  } catch {
    return false;
  }
  const path = parsed.pathname;
  if (rawPathOf(url) !== path) return false;
  const upper = method.toUpperCase();
  const segments = splitPath(path);
  const apiRoot = splitPath(API_PREFIX)[0] ?? "api";
  if (segments[0]?.toLowerCase() !== apiRoot) {
    return upper === "GET" || upper === "HEAD";
  }
  if (path === HEALTH_PATH) return upper === "GET" || upper === "HEAD";
  return BROWSER_ENDPOINTS.some((template) =>
    matches(template, upper, segments),
  );
};
