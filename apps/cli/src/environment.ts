/**
 * The service's environment (release design §3).
 *
 * A user service does not inherit the shell, so `bit start` composes the environment the
 * server runs with and hands it to `systemd-run` **by name** (`unit.ts`):
 *
 * 1. Everything from the shell — `PATH`, `HOME`, harness logins and settings — so the
 *    server runs "as if I launched it" for the harnesses it starts,
 * 2. **minus every catalogue name** (`@bit/env`'s `ENV_NAMES`): bit's own settings come
 *    from `bit.env` and the defaults only, so a shell's stray `PORT` or `HUNT_ROOT` cannot
 *    move the release,
 * 3. **minus Claude Code's own session variables** (`CLAUDECODE`, `CLAUDE_CODE_*`), which a
 *    parent Claude Code session sets and which would make the harness CLIs bit starts
 *    believe they run inside one;
 * 4. then every `bit.env` pair, which wins;
 * 5. then `BIT_CONFIG_DIR`, the installation this is;
 * 6. then the shell's `BIT_PASSWORD`, on `start`/`upgrade` only, which wins over
 *    `bit.env`'s: it is what the operator just typed. `bit start` then takes it out again
 *    and hands it over in a file (`passwordHandoff.ts`), so systemd never holds it.
 */
import { ENV_NAMES } from "@bit/env";

/** Set by a parent Claude Code session; never handed to the service. */
const isClaudeCodeSessionVariable = (name: string): boolean =>
  name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE_");

/** A name `systemd-run --setenv` can carry (no `BASH_FUNC_x%%` and the like). */
export const isPortableName = (name: string): boolean =>
  /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name);

export const composeServiceEnvironment = (input: {
  readonly shell: Record<string, string | undefined>;
  readonly bitEnv: Record<string, string>;
  readonly configDir: string;
  readonly passPassword: boolean;
}): Record<string, string> => {
  const composed: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.shell)) {
    if (value === undefined) continue;
    if (ENV_NAMES.includes(name)) continue;
    if (isClaudeCodeSessionVariable(name)) continue;
    if (!isPortableName(name)) continue;
    composed[name] = value;
  }
  for (const [name, value] of Object.entries(input.bitEnv)) {
    composed[name] = value;
  }
  composed["BIT_CONFIG_DIR"] = input.configDir;
  const password = input.shell["BIT_PASSWORD"];
  if (input.passPassword && password !== undefined && password !== "") {
    composed["BIT_PASSWORD"] = password;
  }
  return composed;
};
