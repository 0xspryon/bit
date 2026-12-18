/**
 * How `BIT_PASSWORD` reaches the service without being in it (release design §3).
 *
 * Every other variable goes over as `systemd-run --setenv=NAME`, and systemd keeps what it
 * was given: the value is in the transient unit's file under `/run/user/<uid>/systemd/` and
 * in `systemctl --user show -p Environment` for as long as the unit lives, restarts
 * included. For a login a harness reads that is the price of a user service. For the
 * server password it is not needed, because the server only has to read it once, store its
 * hash and forget it. So `bit start` writes it to a 0600 file in the 0700 config folder.
 *
 * **Its life** (release review L2):
 *
 * - `bit start` writes it, only when a password is being set (the shell's `BIT_PASSWORD`
 *   or `bit.env`'s);
 * - `bit serve` reads it into the server's environment and leaves it;
 * - the server deletes it **once the hash is stored** (`ensureServerPassword`), so a boot
 *   that fails before that (exit 3, a failed migration) does not lose it, and a restart by
 *   systemd reads it again;
 * - a `bit start` that fails — `systemd-run` refused, or the service exited while starting
 *   — deletes the file it wrote and says the password was not stored.
 *
 * **A leftover is never applied silently.** A file found by a `bit start` that sets no
 * password was written by an earlier start whose password never got stored; that start is
 * refused with a sentence naming the file (`leftoverHandOff`), so the operator decides —
 * set the password again, or delete the file to keep the stored one — rather than having a
 * password typed days ago become the server's without a word.
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { PASSWORD_HANDOFF_FILE } from "@bit/server/release";

export { PASSWORD_HANDOFF_FILE };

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

/**
 * The handed-off password, left in place for the server to delete once its hash is
 * stored; `undefined` when none was handed off.
 */
export const readHandedOffPassword = (
  configDir: string,
): string | undefined => {
  const file = join(configDir, PASSWORD_HANDOFF_FILE);
  if (!existsSync(file)) return undefined;
  const password = readFileSync(file, "utf8");
  return password === "" ? undefined : password;
};

/** Deletes the hand-off file after a failed start; `true` when there was one. */
export const discardHandedOffPassword = (configDir: string): boolean => {
  const file = join(configDir, PASSWORD_HANDOFF_FILE);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
};

/** The sentence refusing a start that sets no password while a leftover file waits. */
export const leftoverHandOff = (configDir: string): string | undefined => {
  const file = join(configDir, PASSWORD_HANDOFF_FILE);
  if (!existsSync(file)) return undefined;
  const written = statSync(file).mtime.toISOString();
  return `${file} holds a password an earlier bit start handed over at ${written}, and the server never stored it, so bit was not started. To set it: BIT_PASSWORD=… bit start. To keep the password already stored, delete that file and start again.`;
};
