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
 * ## Allowed by where a route was registered, refused by default
 *
 * Every route reaches the router through one of two registrars this module hands out:
 *
 * - **the network's** ({@link NetworkReach.network}), given to exactly the route sets a
 *   tablet needs — the browser API (`HttpApiBuilder.layer(BitApi)`, so only what the
 *   browser contract declares), the web app's one route and health;
 * - **loopback's** ({@link NetworkReach.loopbackOnly}), given to everything else: the MCP
 *   endpoints, and any route somebody adds tomorrow through `extraRoutes`.
 *
 * A route added later is therefore refused to the network with no edit here: it is on the
 * loopback registrar unless somebody deliberately moves its layer onto the network's, where
 * a reviewer sees it. That holds outside `/api` too (lan review L5): the web app is allowed
 * because its own route is, not because a path does not start with `/api`, so a new
 * `GET /hooks/agent` beside it is refused.
 *
 * ## The guard asks the router's own question (lan review M1)
 *
 * The guard used to classify the path itself, and the router decodes it — `%61pi` is
 * `api` to the router and was "not the API" to the guard, so `GET /%61pi/v1/…` reached
 * every `/api` GET route. Two parsers of one path will always find a way to disagree.
 *
 * So there is no second parser. Each registrar records every route it is given into a
 * **twin router** — `HttpRouter.make`, the same `FindMyWay` with the same configuration,
 * fed the same routes in the same order — whose handlers only say "network" or "loopback".
 * The guard runs the twin on the request as the real router will see it
 * (`HttpServerRequest.fromWeb`, the same conversion the web handler makes), so whatever
 * decoding, case folding, slash and HEAD-to-GET rules the router applies, the guard
 * applies the same, and the route it finds is the route the router will run. A request the
 * twin finds no route for is refused: the router would have answered 404 too.
 *
 * A refused request gets a bare `404`, before any route's own middleware runs: a peer on
 * the network learns nothing about which agent endpoints there are.
 */
import { Effect, Exit, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as FindMyWay from "effect/http/FindMyWay";

/**
 * The router configuration, one value for the real router and its twin: `controlPlane.ts`
 * passes it to `toWebHandler`, and {@link makeNetworkReach} builds the twin with it. Empty
 * means `FindMyWay`'s defaults (case-insensitive, duplicate and trailing slashes ignored);
 * the point is that there is one.
 */
export const ROUTER_CONFIG: Partial<FindMyWay.RouterConfig> = {};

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

/** What the twin's routes answer: which registrar the matched route came through. */
const NETWORK_ROUTE = HttpServerResponse.empty({ status: 204 });
const LOOPBACK_ROUTE = HttpServerResponse.empty({ status: 404 });

/**
 * The guard and its two registrars, over one twin router. Built once per listener
 * ({@link makeNetworkReach}).
 */
export interface NetworkReach {
  /** Routes registered through this layer answer the network: browser API, web app, health. */
  readonly network: Layer.Layer<
    HttpRouter.HttpRouter,
    never,
    HttpRouter.HttpRouter
  >;
  /** Routes registered through this layer answer loopback only: everything else. */
  readonly loopbackOnly: Layer.Layer<
    HttpRouter.HttpRouter,
    never,
    HttpRouter.HttpRouter
  >;
  /**
   * Whether a peer that is **not** on loopback may make this request: the route the router
   * will match for it came through {@link network}. Loopback peers are not asked.
   */
  readonly reachable: (request: Request) => boolean;
}

/**
 * A registrar: `real` with every route it is given also recorded in `twin`, answering
 * `marker` there. Prefixed routers stay paired, so a prefixed route lands at the same path
 * in both.
 */
const recording = (
  real: HttpRouter.HttpRouter,
  twin: HttpRouter.HttpRouter,
  marker: HttpServerResponse.HttpServerResponse,
): HttpRouter.HttpRouter => {
  // Registered with no context, so no route middleware in this fiber's context wraps the
  // twin's marker: running the twin must run nothing of a route's own.
  const record = (
    routes: ReadonlyArray<HttpRouter.Route<unknown, unknown>>,
    into: HttpRouter.HttpRouter,
  ) =>
    Effect.sync(() => {
      Effect.runSync(
        into.addAll(
          routes.map((route) =>
            HttpRouter.route(route.method, route.path, marker),
          ),
        ) as Effect.Effect<void>,
      );
    });
  const pair = (
    realRouter: HttpRouter.HttpRouter,
    twinRouter: HttpRouter.HttpRouter,
  ): HttpRouter.HttpRouter =>
    HttpRouter.HttpRouter.of({
      ...realRouter,
      prefixed: (prefix) =>
        pair(realRouter.prefixed(prefix), twinRouter.prefixed(prefix)),
      add: (method, path, handler, options) =>
        Effect.andThen(
          record([HttpRouter.route(method, path, marker)], twinRouter),
          realRouter.add(method, path, handler, options),
        ),
      addAll: (routes) =>
        Effect.andThen(
          record(
            routes as ReadonlyArray<HttpRouter.Route<unknown, unknown>>,
            twinRouter,
          ),
          realRouter.addAll(routes),
        ),
      addGlobalMiddleware: (middleware) =>
        realRouter.addGlobalMiddleware(middleware),
      asHttpEffect: () => realRouter.asHttpEffect(),
    });
  return pair(real, twin);
};

/** The guard and its registrars, over a fresh twin router. */
export const makeNetworkReach: Effect.Effect<NetworkReach> = Effect.gen(
  function* () {
    const twin = yield* HttpRouter.make.pipe(
      Effect.provideService(HttpRouter.RouterConfig, ROUTER_CONFIG),
    );
    const answer = twin.asHttpEffect();
    const registrar = (marker: HttpServerResponse.HttpServerResponse) =>
      Layer.effect(
        HttpRouter.HttpRouter,
        Effect.map(HttpRouter.HttpRouter, (real) =>
          recording(real, twin, marker),
        ),
      );
    return {
      network: registrar(NETWORK_ROUTE),
      loopbackOnly: registrar(LOOPBACK_ROUTE),
      reachable: (request) => {
        const matched = Effect.runSyncExit(
          answer.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
            Effect.scoped,
          ),
        );
        return Exit.isSuccess(matched) && matched.value === NETWORK_ROUTE;
      },
    } satisfies NetworkReach;
  },
);
