/**
 * SvelteKit's client hook: an error thrown while loading or navigating (release design
 * §6). Reported when the server has handed this tab a DSN, a no-op otherwise; the page
 * shows SvelteKit's defaults as before (nothing is returned). A `framework` error is
 * SvelteKit's own answer — a route that does not exist — not a fault, and is not reported.
 */
import type { HandleClientError } from "@sveltejs/kit/hooks";

import { reportUnexpected } from "./lib/errorReporting";

export const handleError: HandleClientError = (caught) => {
  if (caught.kind === "framework") return;
  reportUnexpected(caught.error, {
    kind: caught.kind,
    route: caught.event.route.id ?? "",
    url: caught.event.url.pathname,
  });
};
