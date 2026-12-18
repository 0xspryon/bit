/**
 * `bun run dev`: the dev routine, on its own folder and port.
 *
 * The server's defaults are the release's since the release round (`BIT_CONFIG_DIR` `~/.bit`
 * in a released build only, `PORT` 9292), and a server from source refuses to start with
 * `BIT_CONFIG_DIR` unset. So this sets, **when unset**, the values dev always had:
 *
 * - `BIT_CONFIG_DIR=<repo>/apps/server/.runtime/hunt` — the dev data's real folder (the
 *   server task's working directory under turbo is `apps/server`, and the old default was
 *   `<cwd>/.runtime/hunt`);
 * - `HUNT_ROOT=<that>/targets` — so the folder is byte-for-byte the layout it had;
 * - `PORT=3000` — the Vite proxy follows it, as before.
 *
 * Anything already set wins, so `PORT=3100 bun run dev` and a throwaway `BIT_CONFIG_DIR`
 * work as they did with `HUNT_ROOT`.
 *
 * **A `HUNT_ROOT` given alone** is read as the one-root layout it always named: it becomes
 * `BIT_CONFIG_DIR`, and the targets go under its `targets/`. Without that, a recipe written
 * before the split (`HUNT_ROOT=/tmp/uat/hunt bun run dev`) would put its throwaway targets
 * beside the operator's own dev `control.sqlite`, registering them there.
 *
 * Then `turbo run dev` with inherited stdio, and its exit status is this one's.
 */
import { join } from "node:path";

const repositoryRoot = join(import.meta.dir, "..");

const environment: Record<string, string | undefined> = { ...process.env };
const unset = (name: string): boolean =>
  environment[name] === undefined || environment[name] === "";

if (unset("BIT_CONFIG_DIR") && !unset("HUNT_ROOT")) {
  environment["BIT_CONFIG_DIR"] = environment["HUNT_ROOT"];
  environment["HUNT_ROOT"] = join(environment["HUNT_ROOT"] ?? "", "targets");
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
if (unset("PORT")) environment["PORT"] = "3000";

const turbo = Bun.spawn(["turbo", "run", "dev", ...process.argv.slice(2)], {
  cwd: repositoryRoot,
  env: environment,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await turbo.exited);
