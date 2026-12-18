/**
 * The web app, served by the control plane itself in a release (release design §2).
 *
 * In development Vite serves the app and proxies `/api` here. A release has no Vite: the
 * package carries the static build (`apps/web/build`, adapter-static output) at
 * `dist/web/`, and this one listener serves both it and the API, same origin — which is
 * what `apps/web/vite.config.ts` already anticipated ("from the server itself in a
 * packaged deployment"), and why the browser API serves no CORS headers.
 *
 * One `GET /*` route, under every API route (the router prefers a static or parametric
 * route over a wildcard, so the API's own routes answer first):
 *
 * - **Anything under `/api/` is left to the API**: an unknown API path answers the API's
 *   `404`, never `index.html`. A client that mistypes an endpoint must not get a page of
 *   HTML with status 200 back, which it would then fail to parse as something else.
 * - **A file is served only from inside the build folder.** The path is decoded and then
 *   resolved under the folder; anything that resolves outside it (`..`, encoded or not) is
 *   a `404`, so no byte outside the build is ever read. A URL parser already folds a
 *   literal `/../` away; `%2f`-encoded slashes survive it, which is why the check is on
 *   the decoded path and not on the URL.
 * - **An existing regular file is served**, `_app/immutable/` ones as cacheable forever
 *   (their names carry a content hash) and the rest uncached.
 * - **A missing asset is a `404`** (release review n1): anything under `/_app/` — a chunk
 *   an older build named, asked for by a tab opened before an upgrade — and a top-level
 *   name with a file extension (`/favicon.png`, `/robots.txt`). Answered with the page, a
 *   stale chunk would fail to parse as JavaScript rather than fail to load, which the app
 *   cannot tell from a broken build. No client route is either: every route the app makes
 *   is `/` or under `/t/`.
 * - **Anything else answers `index.html`**, uncached: a client-side route (`/targets/x/goal`)
 *   is the app's to resolve.
 */
import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { API_PREFIX } from "@bit/contracts";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import type { ControlPlaneRoutes } from "./controlPlane";

/** `index.html` and other mutable files: revalidated on every load. */
export const NO_CACHE = "no-cache";
/** `_app/immutable/*`: content-hashed names, so a year and `immutable`. */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

/** What a request path resolves to under the build folder. */
export type WebFile =
  | {
      readonly _tag: "file";
      readonly path: string;
      readonly immutable: boolean;
    }
  | { readonly _tag: "index" }
  | { readonly _tag: "api" }
  | { readonly _tag: "missing" }
  | { readonly _tag: "refused" };

/**
 * Where one request path points, decided without serving anything.
 *
 * `pathname` is the URL's path as the client sent it (percent-encoded). Exported so the
 * path check can be held to account directly, with paths a URL parser would not let
 * through a real request.
 */
export const resolveWebFile = (
  directory: string,
  pathname: string,
): WebFile => {
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
    return { _tag: "api" };
  }
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return { _tag: "api" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { _tag: "refused" };
  }
  if (decoded.includes("\0")) return { _tag: "refused" };
  const root = resolve(directory);
  const candidate = resolve(
    root,
    `.${decoded.startsWith("/") ? "" : "/"}${decoded}`,
  );
  const inside = relative(root, candidate);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    return { _tag: "refused" };
  }
  if (inside !== "" && isRegularFile(candidate)) {
    return {
      _tag: "file",
      path: candidate,
      immutable: inside.startsWith(join("_app", "immutable")),
    };
  }
  const asset =
    inside === "_app" ||
    inside.startsWith(`_app${sep}`) ||
    (!inside.includes(sep) && extname(inside) !== "");
  return asset ? { _tag: "missing" } : { _tag: "index" };
};

const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const notFound = () => HttpServerResponse.empty({ status: 404 });

const serveFile = (path: string, cacheControl: string) =>
  HttpServerResponse.fromWeb(
    new Response(Bun.file(path), {
      headers: { "cache-control": cacheControl },
    }),
  );

/**
 * The web build at `directory` as routes for the control plane's router. `main.ts` adds
 * them only when the folder exists, which is a release (`release.ts`'s
 * `WEB_APP_DIRECTORY`); a source run registers nothing and Vite serves the app.
 */
export const webAppRoutes = (directory: string): ControlPlaneRoutes => {
  const index = join(directory, "index.html");
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add("GET", "/*", (request) =>
        Effect.sync(() => {
          const pathname = new URL(request.url, "http://bit.invalid").pathname;
          const found = resolveWebFile(
            directory,
            rawPath(request.url) ?? pathname,
          );
          switch (found._tag) {
            case "api":
            case "missing":
            case "refused":
              return notFound();
            case "file":
              return serveFile(
                found.path,
                found.immutable ? IMMUTABLE_CACHE : NO_CACHE,
              );
            case "index":
              return existsSync(index)
                ? serveFile(index, NO_CACHE)
                : notFound();
          }
        }),
      );
    }),
  );
};

/**
 * The path part of a request target exactly as sent (`/a/b?c` → `/a/b`), before any URL
 * parser normalises dot segments away. `undefined` for an absolute-form target.
 */
const rawPath = (target: string): string | undefined => {
  if (!target.startsWith("/")) return undefined;
  const end = target.search(/[?#]/u);
  return end === -1 ? target : target.slice(0, end);
};
