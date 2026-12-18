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
 * 3. **minus what describes another process rather than the operator's settings**
 *    (release review L4, L5):
 *    - a parent Claude Code session's markers (`CLAUDECODE`, `CLAUDE_CODE_*`,
 *      `CLAUDE_AGENT_SDK_VERSION`, `CLAUDE_EFFORT`, `CLAUDE_PID`, `AI_AGENT`,
 *      `NoDefaultCurrentDirectoryInExePath`) and the T3 Code host's (`T3CODE_*`), which
 *      would make the harness CLIs bit starts believe they run inside that session — the
 *      Agent SDK sets `CLAUDE_AGENT_SDK_VERSION` only when it is unset, so bit's own
 *      children would report the parent's;
 *    - systemd's per-unit variables (`INVOCATION_ID`, `JOURNAL_STREAM`,
 *      `MEMORY_PRESSURE_*`, `LISTEN_*`, `WATCHDOG_*`, `NOTIFY_SOCKET` and the rest
 *      `systemd.exec(5)` lists), which describe the unit the *shell* runs in. Passed as
 *      `--setenv` they override the service's own: `JOURNAL_STREAM` then names the
 *      terminal's stream, `MEMORY_PRESSURE_WATCH` the desktop shell's cgroup.
 *
 *    Kept: what an operator sets on purpose for a harness — `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`,
 *    provider keys, `PATH`, `HOME`;
 * 4. then every `bit.env` pair, which wins;
 * 5. then `BIT_CONFIG_DIR`, the installation this is;
 * 6. then the shell's `BIT_PASSWORD`, on `start`/`upgrade` only, which wins over
 *    `bit.env`'s: it is what the operator just typed. `bit start` then takes it out again
 *    and hands it over in a file (`passwordHandoff.ts`), so systemd never holds it.
 */
import { ENV_NAMES } from "@bit/env";

/**
 * Set by a parent Claude Code session (measured in a Claude Code 2.1 Bash tool's
 * environment, 2026-12-18) or by the T3 Code host it runs in; never handed to the service.
 */
const PARENT_SESSION_NAMES: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "AI_AGENT",
  "NoDefaultCurrentDirectoryInExePath",
]);
const PARENT_SESSION_PREFIXES = ["CLAUDE_CODE_", "T3CODE_"] as const;

/** `systemd.exec(5)`'s per-unit variables: the shell's unit's, never the service's. */
const SYSTEMD_UNIT_NAMES: ReadonlySet<string> = new Set([
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "MEMORY_PRESSURE_WATCH",
  "MEMORY_PRESSURE_WRITE",
  "SYSTEMD_EXEC_PID",
  "MAINPID",
  "MAINPIDFDID",
  "MANAGERPID",
  "MANAGERPIDFDID",
  "NOTIFY_SOCKET",
  "RUNTIME_DIRECTORY",
  "STATE_DIRECTORY",
  "CACHE_DIRECTORY",
  "LOGS_DIRECTORY",
  "CONFIGURATION_DIRECTORY",
  "CREDENTIALS_DIRECTORY",
  "LOG_NAMESPACE",
  "SERVICE_RESULT",
  "EXIT_CODE",
  "EXIT_STATUS",
  "PIDFILE",
  "REMOTE_ADDR",
  "REMOTE_PORT",
  "SO_COOKIE",
  "FDSTORE",
  "DEBUG_INVOCATION",
]);
const SYSTEMD_UNIT_PREFIXES = [
  "LISTEN_",
  "WATCHDOG_",
  "MONITOR_",
  "TRIGGER_",
] as const;

/** A variable that describes another process, not the operator's settings. */
export const isForeignProcessVariable = (name: string): boolean =>
  PARENT_SESSION_NAMES.has(name) ||
  SYSTEMD_UNIT_NAMES.has(name) ||
  PARENT_SESSION_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
  SYSTEMD_UNIT_PREFIXES.some((prefix) => name.startsWith(prefix));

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
    if (isForeignProcessVariable(name)) continue;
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
