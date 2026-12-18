/**
 * Where the Vite dev server forwards `/api` (`apps/web/vite.config.ts`).
 *
 * `BIT_SERVER_URL` when it is set; else `http://127.0.0.1:<PORT>`. **With `PORT` unset, the
 * dev server's port** ({@link DEV_PORT}, what `scripts/dev.ts` gives the server), not
 * `PORT`'s own default: that is the release's 9292, and a Vite started on its own would
 * otherwise talk to an installed bit rather than to the dev server it was started beside
 * (release review L6). A malformed value stops Vite as it stops the server.
 */
import { DEV_PORT } from "./devPort";
import { settingsOrExit } from "./load";

export const devProxyTarget = (
  environment: Record<string, string | undefined> = process.env,
): string => {
  const port = environment["PORT"];
  const settings = settingsOrExit(["serverUrl", "port"], {
    environment: {
      ...environment,
      PORT: port === undefined || port.trim() === "" ? String(DEV_PORT) : port,
    },
  });
  const url = settings.serverUrl?.trim();
  if (url !== undefined && url !== "") return url;
  return `http://127.0.0.1:${String(settings.port)}`;
};
