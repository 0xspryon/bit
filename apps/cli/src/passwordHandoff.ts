/**
 * How `BIT_PASSWORD` reaches the service without being in it (release design §3).
 *
 * Every other variable goes over as `systemd-run --setenv=NAME`, and systemd keeps what it
 * was given: the value is in the transient unit's file under `/run/user/<uid>/systemd/` and
 * in `systemctl --user show -p Environment` for as long as the unit lives, restarts
 * included. For a login a harness reads that is the price of a user service. For the
 * server password it is not needed, because the server only has to read it once, store its
 * hash and forget it. So `bit start` writes it to a 0600 file in the 0700 config folder,
 * and `bit serve` reads and deletes that file before the server loads.
 *
 * A start that fails before `serve` runs leaves the file; the next `start` overwrites it
 * and the next `serve` takes it.
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const PASSWORD_HANDOFF_FILE = "password-to-store";

/**
 * The environment without `BIT_PASSWORD`, which is written to the hand-off file instead,
 * when it is set.
 */
export const handOffPassword = (
  configDir: string,
  environment: Record<string, string>,
): Record<string, string> => {
  const { BIT_PASSWORD: password, ...rest } = environment;
  if (password === undefined || password === "") return rest;
  const file = join(configDir, PASSWORD_HANDOFF_FILE);
  writeFileSync(file, password, { mode: 0o600, flag: "w" });
  // `mode` applies only when the file is created; a leftover one keeps its own.
  chmodSync(file, 0o600);
  return rest;
};

/** The handed-off password, deleted as it is read; `undefined` when none was handed off. */
export const takeHandedOffPassword = (
  configDir: string,
): string | undefined => {
  const file = join(configDir, PASSWORD_HANDOFF_FILE);
  if (!existsSync(file)) return undefined;
  const password = readFileSync(file, "utf8");
  unlinkSync(file);
  return password === "" ? undefined : password;
};
