/**
 * What `bun run dev` (`scripts/dev.ts`) gives the dev routine: the shell's environment with
 * the dev folder and port filled in **where unset** (the reasons are on `scripts/dev.ts`).
 *
 * Pure, so the resolution is tested without starting turbo (fus review O1b): a relative
 * folder is resolved against `cwd`, the folder the operator typed it in, because turbo runs
 * the server in `apps/server`, where it would name another folder.
 *
 * Imports only `node:path` and the dev port, so the script still loads no catalogue.
 */
import { isAbsolute, join, resolve } from "node:path";

import { DEV_PORT } from "./devPort";

export const devEnvironment = (
  shell: Readonly<Record<string, string | undefined>>,
  repositoryRoot: string,
  cwd: string,
): Record<string, string | undefined> => {
  const environment: Record<string, string | undefined> = { ...shell };
  const unset = (name: string): boolean =>
    environment[name] === undefined || environment[name] === "";
  const fromShell = (path: string): string =>
    isAbsolute(path) ? resolve(path) : resolve(cwd, path);

  // A `HUNT_ROOT` alone is the one-root layout it always named. (A relative `HUNT_ROOT` set
  // beside `BIT_CONFIG_DIR` is under it, as everywhere: `paths.ts`.)
  if (unset("BIT_CONFIG_DIR") && !unset("HUNT_ROOT")) {
    environment["BIT_CONFIG_DIR"] = fromShell(environment["HUNT_ROOT"] ?? "");
    environment["HUNT_ROOT"] = join(environment["BIT_CONFIG_DIR"], "targets");
  }
  if (!unset("BIT_CONFIG_DIR")) {
    environment["BIT_CONFIG_DIR"] = fromShell(
      environment["BIT_CONFIG_DIR"] ?? "",
    );
  }
  if (unset("BIT_CONFIG_DIR")) {
    environment["BIT_CONFIG_DIR"] = join(
      repositoryRoot,
      "apps",
      "server",
      ".runtime",
      "hunt",
    );
  }
  if (unset("HUNT_ROOT")) {
    environment["HUNT_ROOT"] = join(
      environment["BIT_CONFIG_DIR"] ?? "",
      "targets",
    );
  }
  if (unset("PORT")) environment["PORT"] = String(DEV_PORT);
  return environment;
};
