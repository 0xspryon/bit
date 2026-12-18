/**
 * The service: its name and the `systemd-run` call that starts it (release design §3).
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * `bit-<first 12 hex of sha256(realpath BIT_CONFIG_DIR)>`: one per installation, the same
 * for `./x`, `/abs/x` and `/abs/x/`, and never another installation's — the scheme
 * `serverScopeId` already uses for the server's scopes. A folder not created yet is
 * resolved instead, which is what the first start creates.
 */
export const unitName = (configDir: string): string => {
  let path: string;
  try {
    path = realpathSync(configDir);
  } catch {
    path = resolve(configDir);
  }
  return `bit-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
};

/**
 * How long systemd waits for bit to stop before killing it: the goal wind-down window,
 * rounded up to seconds, plus 30 s for the rest of the shutdown.
 */
export const timeoutStopSeconds = (windDownMs: number): number =>
  Math.ceil(windDownMs / 1000) + 30;

/**
 * The arguments for `systemd-run`, which is spawned with the composed environment as its
 * own: each variable goes over by **name** (`--setenv=NAME` takes the value from
 * systemd-run's environment), so no value — a login — is on a command line. systemd does
 * keep each value in the transient unit for its lifetime, which is why the server
 * password is not one of them (`passwordHandoff.ts`).
 *
 * - `--collect`: a failed transient unit is unloaded rather than kept in a failed state
 *   that would block the next `--unit=` of the same name. Its journal stays.
 * - `Restart=on-failure`, but `RestartPreventExitStatus=3`: bit exits 3 when restarting
 *   cannot help (`apps/server/src/release.ts`'s `FINAL_EXIT_STATUS`).
 * - `KillMode=mixed`: `SIGTERM` to bit's main process only, so bit's own shutdown winds its
 *   agents down; whatever is left is killed when the timeout runs out.
 */
export const systemdRunArguments = (input: {
  readonly unit: string;
  readonly configDir: string;
  readonly names: readonly string[];
  readonly windDownMs: number;
  readonly bun: string;
  readonly entry: string;
}): string[] => [
  "--user",
  `--unit=${input.unit}`,
  "--collect",
  "--quiet",
  "--expand-environment=no",
  "-p",
  "Restart=on-failure",
  "-p",
  "KillMode=mixed",
  "-p",
  `TimeoutStopSec=${String(timeoutStopSeconds(input.windDownMs))}`,
  "-p",
  "RestartPreventExitStatus=3",
  `--working-directory=${input.configDir}`,
  ...input.names.map((name) => `--setenv=${name}`),
  "--",
  input.bun,
  input.entry,
  "serve",
  "--config-dir",
  input.configDir,
];
