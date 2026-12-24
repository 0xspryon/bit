/**
 * What the CLI's commands do to the machine, behind one interface: systemd, the health
 * route, the journal, the terminal. `bit.ts` takes the live one; the tests pass a fake, so
 * `start`, `stop` and `restore` are tested where their guards take effect (release review
 * L9) — the hand-off at the `systemd-run` call, the confirmation at the restore — rather than
 * only as the helper functions they call.
 */
import {
  LISTENING_PATH,
  parseListening,
  type Listening,
} from "@bit/server/listening";

/** What `systemctl --user show` says of a unit, in the fields `bit` reads. */
export interface UnitStatus {
  /** `active`, `activating`, `inactive`, `failed`…; `inactive` for a unit systemd does not know. */
  readonly active: string;
  /** `running`, `auto-restart`, `dead`…; `dead` for a unit systemd does not know. */
  readonly sub: string;
  /** How often systemd restarted it in this run (`NRestarts`). */
  readonly restarts: number;
  /** When it last became active, as systemd prints it; `""` when it is not. */
  readonly since: string;
}

export interface HealthAnswer {
  readonly status: string;
  readonly version: string | null;
}

export interface CommandResult {
  /** `null` when a signal ended the command, which is not success either. */
  readonly status: number | null;
  readonly stderr: string;
}

export interface Host {
  /** The shell's environment: what the service's environment is composed from. */
  readonly shell: Record<string, string | undefined>;
  readonly systemdRun: (
    args: readonly string[],
    environment: Record<string, string>,
  ) => CommandResult;
  readonly unitStatus: (unit: string) => UnitStatus;
  readonly stopUnit: (unit: string) => CommandResult;
  /**
   * The exit status of the unit's main process as systemd logged it since `sinceMs`, or
   * `undefined` when none was logged. From the journal, because `--collect` unloads a unit
   * that exited, and its `ExecMainStatus` with it (measured on systemd 259).
   */
  readonly exitStatus: (unit: string, sinceMs: number) => number | undefined;
  readonly health: (url: string) => Promise<HealthAnswer | undefined>;
  /**
   * What the running server bound, from its loopback-only answer (lan review L4);
   * `undefined` when it did not answer.
   */
  readonly listening: (url: string) => Promise<Listening | undefined>;
  /**
   * The unit's last `lines` journal lines, from `sinceMs` on when given: a failed start
   * shows its own run's lines, not the end of the run before it (fus review n4).
   */
  readonly journal: (unit: string, lines: number, sinceMs?: number) => string;
  /** Asks `question [y/N]`; anything but y/yes is no, and so is a closed stdin. */
  readonly confirm: (question: string) => Promise<boolean>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/**
 * `journalctl` for one user unit: its last `lines`, and only what it logged from `sinceMs`
 * on, to the millisecond. Whole seconds are not enough: `bit stop` then `bit start`, or the
 * stop inside `bit upgrade`, often fall in the same second, and the excerpt then opened
 * with the previous run's "Stopping", "stopped" and "Consumed" lines (lan live check).
 * `journalctl` reads a fractional `@` epoch.
 */
export const journalArguments = (
  unit: string,
  options: { readonly lines?: number; readonly sinceMs?: number | undefined },
): string[] => [
  "journalctl",
  "--user",
  "-u",
  unit,
  ...(options.sinceMs === undefined
    ? []
    : [`--since=@${(Math.floor(options.sinceMs) / 1000).toFixed(3)}`]),
  ...(options.lines === undefined ? [] : ["-n", String(options.lines)]),
];

/**
 * The exit status in `journalctl -o json` output: the **last** `EXIT_STATUS` logged, since
 * the journal is oldest first and a run that failed and was restarted logs one per exit
 * (fus review n1, mutant O5). `undefined` when none was logged.
 */
export const lastExitStatus = (json: string): number | undefined => {
  let status: number | undefined;
  for (const line of json.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const entry = JSON.parse(line) as { EXIT_STATUS?: unknown };
      const value = Number(entry.EXIT_STATUS);
      if (entry.EXIT_STATUS !== undefined && Number.isInteger(value)) {
        status = value;
      }
    } catch {
      // Not a JSON line: skipped.
    }
  }
  return status;
};

/** A command's result, captured. */
const capture = (command: readonly string[]) => {
  const result = Bun.spawnSync([...command], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

/** One line from stdin; `undefined` at its end. */
const readLine = async (): Promise<string | undefined> => {
  for await (const line of console) return line;
  return undefined;
};

const showUnit = (unit: string): UnitStatus => {
  const shown = capture([
    "systemctl",
    "--user",
    "show",
    "-p",
    "ActiveState",
    "-p",
    "SubState",
    "-p",
    "NRestarts",
    "-p",
    "ActiveEnterTimestamp",
    unit,
  ]).stdout;
  const field = (name: string): string =>
    new RegExp(`^${name}=(.*)$`, "mu").exec(shown)?.[1]?.trim() ?? "";
  const restarts = Number.parseInt(field("NRestarts"), 10);
  const active = field("ActiveState");
  return {
    active: active === "" ? "inactive" : active,
    sub: field("SubState") === "" ? "dead" : field("SubState"),
    restarts: Number.isNaN(restarts) ? 0 : restarts,
    since: field("ActiveEnterTimestamp"),
  };
};

export const liveHost: Host = {
  shell: process.env,
  systemdRun: (args, environment) => {
    const launched = Bun.spawnSync(["systemd-run", ...args], {
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      status: launched.exitCode,
      stderr: launched.stderr.toString().trim(),
    };
  },
  unitStatus: showUnit,
  stopUnit: (unit) => {
    const stopped = capture(["systemctl", "--user", "stop", unit]);
    return { status: stopped.status, stderr: stopped.stderr.trim() };
  },
  exitStatus: (unit, sinceMs) =>
    lastExitStatus(
      capture([
        ...journalArguments(unit, { sinceMs }),
        "-o",
        "json",
        "--no-pager",
      ]).stdout,
    ),
  health: async (url) => {
    try {
      const response = await fetch(`${url}/api/v1/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as HealthAnswer;
    } catch {
      return undefined;
    }
  },
  listening: async (url) => {
    try {
      const response = await fetch(`${url}${LISTENING_PATH}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return undefined;
      return parseListening(await response.json());
    } catch {
      return undefined;
    }
  },
  journal: (unit, lines, sinceMs) =>
    capture([...journalArguments(unit, { lines, sinceMs }), "--no-pager"])
      .stdout,
  confirm: async (question) => {
    process.stdout.write(`${question} [y/N] `);
    const answer = (await readLine())?.trim().toLowerCase();
    return answer === "y" || answer === "yes";
  },
  out: (line) => {
    console.log(line);
  },
  err: (line) => {
    console.error(line);
  },
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
};

/** Whether a unit is up or on its way up or down: not one a start may start again. */
export const isRunning = (status: UnitStatus): boolean =>
  ["active", "activating", "reloading", "deactivating"].includes(status.active);
