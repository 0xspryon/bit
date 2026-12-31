/**
 * The one HTTP listener this control plane serves.
 *
 * There were two listeners and, in a separate process, a third hand-written one: the MCP
 * endpoint the worker calls back into, the policy endpoint the harness-side hook
 * consulted before a tool ran (removed with the gate on 2026-11-06), and `main.ts`'s own
 * `Bun.serve` answering the health route out of a bare `fetch` callback. They are one listener now — one port, one origin
 * policy, one shutdown path, one base URL to hand out — and `main.ts` serves *this*
 * rather than a second composition of its own.
 *
 * **The routes keep their own postures, and that is the point of merging on a router
 * rather than in a `fetch` handler.** `McpServer.layerHttp` applies its bearer
 * middleware to the MCP protocol layer, not to the router, so:
 *
 * - `/api/v1/mcp` fails closed. No credential, an unknown one or an expired one is a
 *   `401` before any protocol handling, tool list or dispatch.
 * - `/api/v1/health` is unauthenticated and says one word. It is a liveness answer for
 *   the browser app and a proxy, and it deliberately reports nothing about the store,
 *   the harness or any attempt: a health endpoint that leaks internal state is a
 *   reconnaissance surface, and one that fails when a subsystem is degraded cannot be
 *   used to tell "the process is up" from "the database is slow".
 *
 * Sharing a port does not blur that: a request is routed by path first, and each route
 * carries whatever admission its own layer declared.
 *
 * **The browser-facing API arrives the same way**, through `extraRoutes`. It is declared
 * once in `@bit/contracts` with `effect/http-api` and implemented in `browserApi.ts`,
 * and it carries its own guard — `HttpApiMiddleware` with `HttpApiSecurity.bearer`,
 * resolved against the browser session registry, which is a *different* registry from the
 * MCP credentials this file's `/api/v1/mcp` route uses. The three routes below are not
 * re-posted through that API and are not wrapped by it: merging happens on the router, so
 * each route still carries only what its own layer declared.
 *
 * **The MCP route no longer carries one target's store.** It takes
 * {@link TargetStores} — the per-target resolver — and the tool handler reaches a store
 * with the target id its credential carries (`mcp/tools.ts`). What this file used to do
 * was yield one `ObservationStore` and provide it to the MCP application layer, which
 * meant every authenticated write in this process landed in whichever database the
 * entrypoint had resolved at startup. A caller with a single database and no fleet builds
 * the resolver over it with `TargetStores.ofStore`.
 *
 * **The fixture is not here, deliberately.** `fixture/server.ts` is the simulated target
 * under test and keeps its own listener. Putting it on this port would mean the worker
 * probing "the target" was probing the control plane's own origin, would collapse the
 * pretence that it is a third party, and would let a fixture fault take down the
 * endpoint the worker needs in order to record what it saw.
 *
 * What the router gives these routes over the two `Bun.serve` callbacks it replaces:
 * method handling, `415` on the wrong content type, `406` on the wrong accept header and
 * origin checks, none of which the hand-written policy handler did.
 */
import { SessionTasks } from "../agent/sessionTasks";
import { LIVE_HEARTBEAT_SECONDS, apiPath, type Health } from "@bit/contracts";
import { Context, Effect, Layer, Logger } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { McpCredentials } from "../mcp/credentials";
import {
  GOAL_MCP_PATH,
  IMPORTER_MCP_PATH,
  MCP_PATH,
  EVALUATOR_MCP_PATH,
  WORKER_EVALUATOR_MCP_PATH,
  FALLBACK_MCP_PATH,
  PLANNER_MCP_PATH,
  BUTLER_MCP_PATH,
  CHALLENGER_MCP_PATH,
  TRIAGER_MCP_PATH,
  REVIEWER_MCP_PATH,
  McpCallCounter,
  mcpApplicationLayer,
} from "../mcp/server";
import type { ScopeImportProgress } from "../import/progress";
import type { GoalBriefingCeiling, GoalPlanning } from "../mcp/goalTools";
import type { PlannerHarnesses } from "../mcp/plannerTools";
import { TargetStores } from "../persistence/targetStores";
import { RELEASE_VERSION } from "../release";
import {
  ROUTER_CONFIG,
  isLoopbackAddress,
  makeNetworkReach,
} from "./networkReach";
import {
  LISTENING_PATH,
  missingAddress,
  type Listening,
  type MissingAddress,
} from "./listening";
import { logServerFaults } from "./serverFaults";
import type { GuidedSessions } from "../mcp/placementGuide";

/** The one path the health route answers on, under the shared API prefix. */
export const HEALTH_PATH = apiPath("health");

/**
 * Registers `GET {@link HEALTH_PATH}` on the ambient router.
 *
 * Built per request rather than once at registration: a response value is cheap, and a
 * handler that returns a shared instance invites a later edit to start mutating it.
 */
const healthRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add(
      "GET",
      HEALTH_PATH,
      Effect.sync(() =>
        HttpServerResponse.jsonUnsafe({
          status: "ok",
          // The release's version, for `bit status` (release design §2); `null` from source.
          version: RELEASE_VERSION ?? null,
        } satisfies Health),
      ),
    );
  }),
);

/**
 * Extra routes to register on the same router.
 *
 * This is how the browser-facing `HttpApi` gets onto this listener: `main.ts` builds
 * `browserApiRoutes(...)`, provides it everything but the router, and hands it in. It is
 * a parameter rather than a merge inside this module for two reasons. The services those
 * routes need — the fleet registry, the browser session map — are not services this
 * endpoint has any other use for, and making them hard requirements would oblige every
 * existing caller (the spike demos, three test suites) to stand up a fleet in order to
 * serve `/api/v1/health`. And a caller that passes nothing gets exactly the three routes
 * this file has always served, which is what keeps the merge from changing what was
 * already here.
 *
 * The layer must already have everything resolved except the router. Whatever it
 * registers carries its own admission posture; nothing here wraps it, and it cannot wrap
 * the routes below.
 *
 * Anything a route set needs — the narration bus, for one — is the caller's to hand in
 * the same way, with `Layer.succeedContext` over an instance read out of its own graph.
 * This endpoint does not know about those services and must not grow a list of them.
 */
/**
 * How long this listener lets a connection sit with no traffic before closing it, in
 * seconds.
 *
 * **This is not a tuning knob, it is an invariant, and leaving it unset was a bug a
 * browser found.** `Bun.serve`'s `idleTimeout` defaults to **10 seconds** and closes any
 * connection with no bytes in either direction for that long. A Server-Sent Events stream
 * watching a quiet target is exactly that: the live transcript sends a `LiveCursor` every
 * {@link LIVE_HEARTBEAT_SECONDS} and nothing in between, so the default closed the
 * connection at ten seconds — before the twenty-second heartbeat that was supposed to keep
 * it alive could fire. In a browser the transcript went dead after ten seconds on a target
 * with nothing running, and because the proxy in front of it kept the downstream response
 * open, nothing said so.
 *
 * It is **derived** from the heartbeat rather than written beside it, so the two cannot
 * drift: three times the heartbeat leaves room for a heartbeat to be late without the
 * listener giving up, and `LIVE_HEARTBEAT_SECONDS` is the contract's constant that the
 * stream itself also derives from. The floor of 30 keeps the ordinary request paths —
 * MCP, the browser API — from inheriting a short timeout if the heartbeat is ever
 * shortened, and `Bun.serve` caps `idleTimeout` at 255 seconds, which is the other clamp.
 *
 * The invariant that matters, asserted in `browserApi.test.ts`:
 * `CONTROL_PLANE_IDLE_TIMEOUT > LIVE_HEARTBEAT_SECONDS`.
 */
export const CONTROL_PLANE_IDLE_TIMEOUT = Math.min(
  255,
  Math.max(30, LIVE_HEARTBEAT_SECONDS * 3),
);

/** The address every agent URL names, and the listener's unless `BIT_HOST` says more. */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * How often a `BIT_HOST` address bit could not bind is tried again (lan review L3): Wi-Fi
 * that comes up after bit, or a DHCP lease that comes back with the same address, is then
 * served without a restart.
 */
export const REBIND_INTERVAL_MS = 30 * 1000;

export type ControlPlaneRoutes = Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter
>;

export interface ControlPlaneHandle {
  /**
   * `http://127.0.0.1:<port>`, the origin every URL bit hands an agent is built on —
   * whatever `BIT_HOST` exposes, an agent reaches bit over loopback, and the routes it
   * calls answer nothing else (`networkReach.ts`).
   */
  readonly origin: string;
  /** The port the listener took: {@link origin}'s, and the exposed address's too. */
  readonly port: number;
  /**
   * The addresses listened on right now, loopback first: `["127.0.0.1"]` unless `BIT_HOST`
   * says more (round "lan"), and without a `BIT_HOST` address bit could not bind yet.
   */
  readonly hosts: readonly string[];
  /** What is bound and what is missing, as `GET /api/v1/listening` tells the CLI. */
  readonly listening: Effect.Effect<Listening>;
  /** Where a **worker attempt**'s MCP client connects. `record_observation` is here. */
  readonly mcpUrl: string;
  /**
   * Where a **planner round**'s MCP client connects.
   *
   * A second URL rather than the same one, because the two endpoints advertise different
   * tool lists and each refuses the other's credential. `mcp/server.ts`'s header sets out
   * why the role boundary is a path *and* a grant check rather than a filter over one
   * toolkit.
   */
  readonly plannerMcpUrl: string;
  /** Where a round's **fallback main agent**'s MCP client connects (round fallback1). */
  readonly fallbackMcpUrl: string;
  /** Where the **main agent evaluator**'s MCP client connects (round fallback1). */
  readonly evaluatorMcpUrl: string;
  /** Where the **worker evaluator**'s MCP client connects (round workerfb1). */
  readonly workerEvaluatorMcpUrl: string;
  /** Where a **challenger stage**'s MCP client connects (goal-loop slice 4a). */
  readonly challengerMcpUrl: string;
  /** Where a round's **butler stage**'s MCP client connects (surface tree ST3b-1). */
  readonly butlerMcpUrl: string;
  /** Where a **triager**'s MCP client connects (findings loop F4): `submit_verdict`. */
  readonly triagerMcpUrl: string;
  /** Where a **report reviewer**'s MCP client connects (findings loop F6b-1). */
  readonly reviewerMcpUrl: string;
  /**
   * Where a **goal agent**'s MCP client connects.
   *
   * A third URL, for the second one's reason. `steer_planner`, `wake_planner`
   * and the goal reads are here, and `create_exploration_intent` is not — on any path this agent's
   * credential is accepted at.
   */
  readonly goalMcpUrl: string;
  /**
   * Where the **scope importer**'s MCP client connects.
   *
   * A fourth URL, for {@link plannerMcpUrl}'s reason. `add_scope_entry`,
   * `record_imported_asset` and `read_scope` are here, and on no path any other
   * credential is accepted at (D13). The goal path serves a `read_scope` of its own (round
   * uata): a read with the same answer, and neither write.
   */
  readonly importerMcpUrl: string;
  /** Liveness, on the same origin as the other two. */
  readonly healthUrl: string;
  /** Authenticated MCP requests served, for asserting the worker really reached us. */
  readonly callCount: Effect.Effect<number>;
}

/**
 * Serves the control plane on loopback until the surrounding scope closes.
 *
 * The web handler and the Bun listener are both scope-owned: `dispose()` tears down the
 * application layer the handler built, and `stop(true)` closes the listener.
 */
export class ControlPlaneEndpoint extends Context.Service<
  ControlPlaneEndpoint,
  ControlPlaneHandle
>()("bit/http/ControlPlaneEndpoint") {
  static readonly layer = (options: {
    readonly port?: number;
    /**
     * The address to listen on, from `BIT_HOST` (round "lan"). Unset: `127.0.0.1`, as
     * always. `0.0.0.0` or `::` listen on every interface, loopback included. Any other
     * address is listened on **beside** `127.0.0.1`, on the same port, so the URLs handed
     * to agents keep working. Whatever is exposed, a peer that is not on loopback reaches
     * only the web app, the browser API and health (`networkReach.ts`).
     */
    readonly host?: string | undefined;
    /**
     * The peer address of a request, overriding `Bun.Server.requestIP`. For tests, and
     * only for tests: a test cannot send from a LAN address, and the claim worth checking
     * is what the listener does with one.
     */
    readonly peerAddress?:
      ((request: Request) => string | undefined) | undefined;
    /**
     * Merged onto the same router, **answering loopback only** whatever `BIT_HOST` says.
     * See {@link ControlPlaneRoutes}. A route an agent or a harness hook calls goes here.
     */
    readonly extraRoutes?: ControlPlaneRoutes | undefined;
    /**
     * Merged onto the same router and **reachable from the network** when `BIT_HOST`
     * exposes the listener: the browser API and the web app, which `main.ts` passes, and
     * nothing else (lan review L5, `networkReach.ts`). Everything not passed here — the
     * MCP endpoints, {@link extraRoutes} — answers loopback only.
     */
    readonly networkRoutes?: ControlPlaneRoutes | undefined;
    /**
     * The harness catalogue the planner's `list_harnesses` answers from.
     *
     * Passed as a **layer carrying an already-reduced list** rather than as the
     * `HarnessResolver` itself, for the reason the body below gives about the router's own
     * memo map: a requirement crossing that boundary is built a second time, and a second
     * resolver means a second set of built harnesses. Omitted — which is what every test
     * and every spike does — the planner is told this server configures none, which for a
     * caller that has not passed one is true.
     */
    readonly harnesses?: Layer.Layer<PlannerHarnesses> | undefined;
    /**
     * The two planning operations the goal agent's `steer_planner` and `wake_planner` reach.
     *
     * Passed as a layer carrying already-built functions for exactly the reason
     * {@link harnesses} is, and with a sharper consequence: a `PlanSupervisor` *required*
     * through this boundary would be built a second time inside the router's memo map, and
     * two supervisors in one process would hold two fiber maps and two sets of goal claims
     * that could not see each other. Omitted — which every test and every spike does — the
     * goal agent is told this server has no harness, which for such a caller is true.
     */
    readonly planning?: Layer.Layer<GoalPlanning> | undefined;
    /**
     * The ceiling the goal agent's `get_goal_briefing` reads under.
     *
     * Passed as a layer carrying the configured number for {@link planning}'s reason, and
     * omitted everywhere but `main.ts`: a test or a spike that configures nothing gets the
     * same default every other briefing call site falls back to. Threading it is what makes
     * the agent's own read and `wake_planner` agree about one goal — a review found them
     * disagreeing in both directions.
     */
    readonly briefingCeiling?: Layer.Layer<GoalBriefingCeiling> | undefined;
    /**
     * The registry the importer's tool calls land in, as an already-built value.
     *
     * Passed for {@link planning}'s reason. `mcp/server.ts`'s own option records the
     * failure if it were required instead: the importer's toolkit and the panel's read
     * would be looking at two different maps, so every call would land and the receipt
     * would be blank.
     */
    readonly scopeImports?: Layer.Layer<ScopeImportProgress> | undefined;
    /**
     * The run supervisor's steer and stop, the goal loop's signals and the resolver, for the
     * worker chain's tools (slices 5a, 6c): any subset, each read optionally.
     */
    readonly workers?: Layer.Layer<never> | undefined;
    /**
     * Every live session's task and write gate (goal port slice F), as the one instance the
     * supervisors register into: `bit_read_task` and the gated tools read it.
     */
    readonly tasks?: Layer.Layer<SessionTasks> | undefined;
    /**
     * The placement guide's guided set (`mcp/placementGuide.ts`), as the one value the run
     * supervisor re-arms on a compaction. Given (`main.ts`), a worker session's first
     * `record_observation` is answered with the guide and records nothing; absent, no
     * guide, so a test that records first thing records.
     */
    readonly placementGuide?: GuidedSessions | undefined;
    /**
     * Seconds a connection may be idle, overriding {@link CONTROL_PLANE_IDLE_TIMEOUT}.
     *
     * For tests, and only for tests: the claim worth checking is that a heartbeat keeps a
     * connection alive *past* the listener's idle timeout, and checking it against the real
     * sixty seconds would be a sixty-second test. Nothing in the server passes this.
     */
    readonly idleTimeout?: number | undefined;
    /**
     * The largest request body the listener reads, in bytes (A6 F9). Bun's own default is
     * 128 MiB; `main.ts` passes the upload total plus room for the message, so raising
     * `UPLOAD_MAX_TOTAL_BYTES` past that is not answered by Bun with an empty `413` before
     * the server's own sentence could be.
     */
    readonly maxRequestBodySize?: number | undefined;
    /** How often a missing `BIT_HOST` address is tried again; tests only. */
    readonly rebindIntervalMs?: number | undefined;
  }) =>
    Layer.effect(
      ControlPlaneEndpoint,
      Effect.gen(function* () {
        const counter = yield* McpCallCounter;
        // The MCP route dispatches each write to the target its credential names, so what
        // this listener carries is the *resolver*, not one target's store. It used to be
        // `ObservationStore` and the swap is the whole point of the change: one yield of a
        // store here was what made this process serve one target.
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;
        // The loggers this listener is built under, carried into the router's own
        // runtime: `toWebHandler` runs every request in a context built from the
        // application layer alone, so without this a route's log — a 5xx, a tool call
        // that could not reach the store — goes to Effect's default console logger and
        // never to the error reporter `main.ts` installs (release design §6).
        const loggers = yield* Logger.CurrentLoggers;

        // Both route sets are built into one router, so `toWebHandler` returns a single
        // handler for the single listener below. Services are passed in rather than
        // rebuilt: the store's connection and the credential registry are the ones the
        // rest of the program already holds.
        // Every route is registered through one of the guard's two registrars, so the
        // guard knows which answer the network: the ones passed as `networkRoutes`, and
        // health. The rest — the MCP endpoints, `extraRoutes`, anything added later — are
        // loopback only without a line of their own (`networkReach.ts`).
        const reach = yield* makeNetworkReach;

        // What is bound, for `GET /api/v1/listening` and the startup log (lan review L3, L4).
        const configuredHost = options.host;
        const bound: string[] = [];
        let missing: MissingAddress | undefined;
        let boundPort = 0;
        const listeningNow = (): Listening => ({
          port: boundPort,
          configured: configuredHost ?? null,
          bound: [...bound],
          missing: missing ?? null,
        });
        // Loopback only, like every route not passed as the network's: a peer on the
        // network does not learn this machine's addresses from it.
        const listeningRoute = Layer.effectDiscard(
          Effect.gen(function* () {
            const router = yield* HttpRouter.HttpRouter;
            yield* router.add(
              "GET",
              LISTENING_PATH,
              Effect.sync(() => HttpServerResponse.jsonUnsafe(listeningNow())),
            );
          }),
        );
        const application = Layer.mergeAll(
          Layer.mergeAll(
            mcpApplicationLayer({
              ...(options.harnesses === undefined
                ? {}
                : { harnesses: options.harnesses }),
              ...(options.planning === undefined
                ? {}
                : { planning: options.planning }),
              ...(options.briefingCeiling === undefined
                ? {}
                : { briefingCeiling: options.briefingCeiling }),
              ...(options.scopeImports === undefined
                ? {}
                : { scopeImports: options.scopeImports }),
              ...(options.workers === undefined
                ? {}
                : { workers: options.workers }),
              ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
              placementGuide: options.placementGuide,
            }),
            listeningRoute,
            options.extraRoutes ?? Layer.empty,
          ).pipe(Layer.provide(reach.loopbackOnly)),
          Layer.mergeAll(
            healthRoutes,
            options.networkRoutes ?? Layer.empty,
          ).pipe(Layer.provide(reach.network)),
        ).pipe(
          Layer.provideMerge(Layer.succeed(Logger.CurrentLoggers, loggers)),
          Layer.provideMerge(Layer.succeed(TargetStores, stores)),
          Layer.provideMerge(Layer.succeed(McpCredentials, credentials)),
          Layer.provideMerge(Layer.succeed(McpCallCounter, counter)),
        );

        const web = yield* Effect.acquireRelease(
          Effect.sync(() =>
            // No line per request; one per server fault (`serverFaults.ts`).
            HttpRouter.toWebHandler(application, {
              // The guard's twin router is built with the same configuration.
              routerConfig: ROUTER_CONFIG,
              disableLogger: true,
              middleware: logServerFaults,
            }),
          ),
          (handler) => Effect.promise(() => handler.dispose()),
        );

        /**
         * Every request, before the router: a peer that is not on loopback — or that the
         * listener saw no address for — reaches only a route registered as the network's,
         * decided on the route the router itself will match (round "lan"; lan review M1, L5).
         */
        const serveRequest = (
          request: Request,
          running: Bun.Server<undefined>,
        ): Response | Promise<Response> => {
          const peer =
            options.peerAddress === undefined
              ? running.requestIP(request)?.address
              : options.peerAddress(request);
          if (!isLoopbackAddress(peer) && !reach.reachable(request)) {
            return new Response(null, { status: 404 });
          }
          return web.handler(request);
        };

        const listen = (hostname: string, port: number) =>
          Effect.acquireRelease(
            Effect.try({
              try: () =>
                Bun.serve({
                  hostname,
                  port,
                  // See `CONTROL_PLANE_IDLE_TIMEOUT`. Unset, Bun's ten-second default closes
                  // every idle live-transcript connection before its heartbeat can fire.
                  idleTimeout:
                    options.idleTimeout ?? CONTROL_PLANE_IDLE_TIMEOUT,
                  ...(options.maxRequestBodySize === undefined
                    ? {}
                    : { maxRequestBodySize: options.maxRequestBodySize }),
                  fetch: serveRequest,
                }),
              catch: (cause) => cause,
            }),
            (running) => Effect.promise(() => running.stop(true)),
          );

        const host = options.host ?? LOOPBACK_HOST;
        const everyInterface = host === "0.0.0.0" || host === "::";
        // Loopback first, always — unless every interface includes it — so the port is
        // known before an exposed address is bound beside it. Loopback failing to bind is
        // fatal: nothing, not even an agent, could reach this server.
        const server = yield* Effect.orDie(
          listen(everyInterface ? host : LOOPBACK_HOST, options.port ?? 0),
        );
        boundPort = server.port ?? 0;
        bound.push(everyInterface ? host : LOOPBACK_HOST);
        if (!everyInterface && host !== LOOPBACK_HOST) {
          /**
           * **An exposed address that cannot be bound does not take loopback down** (lan
           * review L3). A `BIT_HOST` address missing at a (re)start — Wi-Fi not up yet, a
           * DHCP lease that changed — used to end the process with a raw `EADDRNOTAVAIL`,
           * and the agents and the local browser went with it. Now loopback is served, the
           * reason is said in one sentence, and the address is tried again every
           * {@link REBIND_INTERVAL_MS} until it binds.
           */
          const interval = options.rebindIntervalMs ?? REBIND_INTERVAL_MS;
          const codeOf = (cause: unknown) => {
            const code = (cause as { readonly code?: unknown } | undefined)
              ?.code;
            return typeof code === "string" ? code : undefined;
          };
          const bindExposed = Effect.gen(function* () {
            const attempt = yield* Effect.result(listen(host, boundPort));
            if (attempt._tag === "Success") {
              bound.push(host);
              missing = undefined;
              return true;
            }
            missing = missingAddress(
              host,
              boundPort,
              codeOf(attempt.failure),
              Math.max(1, Math.round(interval / 1000)),
            );
            return false;
          });
          if (!(yield* bindExposed)) {
            yield* Effect.logWarning(missing?.sentence ?? "");
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                while (true) {
                  yield* Effect.sleep(interval);
                  if (yield* bindExposed) {
                    yield* Effect.logInfo(
                      `listening on ${host} again (BIT_HOST): the network reaches the web app, the browser API and health`,
                    );
                    return;
                  }
                }
              }),
            );
          }
        }

        const origin = `http://${LOOPBACK_HOST}:${String(server.port)}`;
        return ControlPlaneEndpoint.of({
          origin,
          port: boundPort,
          get hosts() {
            return [...bound];
          },
          listening: Effect.sync(listeningNow),
          mcpUrl: `${origin}${MCP_PATH}`,
          plannerMcpUrl: `${origin}${PLANNER_MCP_PATH}`,
          fallbackMcpUrl: `${origin}${FALLBACK_MCP_PATH}`,
          evaluatorMcpUrl: `${origin}${EVALUATOR_MCP_PATH}`,
          workerEvaluatorMcpUrl: `${origin}${WORKER_EVALUATOR_MCP_PATH}`,
          challengerMcpUrl: `${origin}${CHALLENGER_MCP_PATH}`,
          butlerMcpUrl: `${origin}${BUTLER_MCP_PATH}`,
          triagerMcpUrl: `${origin}${TRIAGER_MCP_PATH}`,
          reviewerMcpUrl: `${origin}${REVIEWER_MCP_PATH}`,
          goalMcpUrl: `${origin}${GOAL_MCP_PATH}`,
          importerMcpUrl: `${origin}${IMPORTER_MCP_PATH}`,
          healthUrl: `${origin}${HEALTH_PATH}`,
          callCount: counter.count,
        });
      }),
    );
}
