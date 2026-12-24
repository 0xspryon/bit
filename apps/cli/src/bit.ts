#!/usr/bin/env bun
/**
 * `bit`: runs a released bit in the background from its own folder (release design §3).
 *
 * `bit start` composes the service's environment (`environment.ts`), starts the server as
 * a transient user service (`unit.ts`) and waits for its health route; `stop`, `status`,
 * `logs`, `open`, `backup`, `restore` and `upgrade` act on that service and that folder.
 * `bit serve` is what the service runs: the server in the foreground.
 *
 * **Which installation.** `--config-dir <path>` wins; else the shell's `BIT_CONFIG_DIR` —
 * the one catalogue variable the CLI takes from the shell, since it names the installation
 * (and `bit.env` lives inside it); else `~/.bit`, in a release only: run from source, the
 * CLI refuses rather than fall back to the operator's real installation, as the server
 * does. Always resolved to an absolute path, so `./x`, `/abs/x` and `/abs/x/` are one
 * installation with one service.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  ALL_KEYS,
  loadSettings,
  renderProblems,
  resolveSettingPath,
  type EnvironmentProblem,
  type Settings,
} from "@bit/env";
import {
  BACKUPS_DIRECTORY,
  UNKNOWN_VERSION,
  changedSinceBackup,
  lastRunVersion,
  listBackups,
  readBackup,
  restoreBackup,
  storedPasswordHash,
  takeBackup,
  type Backup,
  type FleetRoots,
} from "@bit/server/backups";
import { CONTROL_FILE } from "@bit/server/fleet";
import {
  FIRST_PASSWORD_FILE,
  RELEASE_VERSION,
  sourceRunRefusal,
} from "@bit/server/release";
import { Effect } from "effect";

import { runningActivity } from "./activity";
import {
  BIT_ENV_FILE,
  bitEnvTemplate,
  lineSetting,
  parseBitEnv,
} from "./bitEnv";
import { composeServiceEnvironment } from "./environment";
import { isRunning, liveHost, type HealthAnswer, type Host } from "./host";
import {
  discardHandedOffPassword,
  handOffPassword,
  leftoverHandOff,
  readHandedOffPassword,
} from "./passwordHandoff";
import { listeningLines, networkLines } from "./network";
import { checkBind } from "./port";
import { systemdRunArguments, unitName } from "./unit";

/** What `--version` says, and what a backup is labelled with, from source. */
const VERSION = RELEASE_VERSION ?? "source";
const HEALTH_WAIT_MS = 60_000;
/**
 * The exit status when the operator answers no to a prompt (`stop`, `restore`, `upgrade`):
 * nothing was done, which a script should be able to tell from success (release review n7).
 */
export const DECLINED_STATUS = 1;

const USAGE = `bit ${VERSION} — runs bit in the background from its own folder

usage: bit <command> [--config-dir <path>]

  start             start the server as a user service; prints the URL (and, on the
                    first start, the generated password, once)
  stop [--yes]      stop it; asks first when goals or agents are running
  status            running or not, version, URL, folders, uptime, last backup
  logs [-f]         the service's journal
  open              open the web app in the browser
  serve             run the server in the foreground (what the service runs)
  backup            back up every database now
  restore <backup> [--yes]
                    put a backup's databases back (the server must be stopped);
                    a bare name is a folder under <config>/backups/
  upgrade <file.tgz> [--yes]
                    stop, install the package with bun add -g, start
  --version         the installed version

The installation is --config-dir, else $BIT_CONFIG_DIR, else ~/.bit.
Answering no to a prompt (stop, restore, upgrade) exits with status 1: nothing was done.`;

interface Options {
  readonly command: string | undefined;
  readonly operands: readonly string[];
  readonly configDir: string | undefined;
  readonly yes: boolean;
  readonly follow: boolean;
}

/** Thrown for a refusal: printed as the sentence, exit 1 (or the given status). */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status = 1,
  ) {
    super(message);
  }
}

export const parseArguments = (argv: readonly string[]): Options => {
  let command: string | undefined;
  const operands: string[] = [];
  let configDir: string | undefined;
  let yes = false;
  let follow = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--config-dir") {
      const value = argv[index + 1];
      if (value === undefined || value === "") {
        throw new Refusal("--config-dir needs a folder");
      }
      configDir = value;
      index += 1;
    } else if (argument.startsWith("--config-dir=")) {
      configDir = argument.slice("--config-dir=".length);
    } else if (argument === "--yes" || argument === "-y") {
      yes = true;
    } else if (argument === "-f" || argument === "--follow") {
      follow = true;
    } else if (argument === "--version" || argument === "-v") {
      command ??= "--version";
    } else if (argument === "--help" || argument === "-h") {
      command ??= "help";
    } else if (argument.startsWith("-")) {
      throw new Refusal(`unknown option ${argument}\n\n${USAGE}`);
    } else if (command === undefined) {
      command = argument;
    } else {
      operands.push(argument);
    }
  }
  return { command, operands, configDir, yes, follow };
};

/**
 * `--config-dir`, else the shell's `BIT_CONFIG_DIR`, else `~/.bit` in a release; absolute.
 * From source, with neither given, a refusal.
 */
export const resolveConfigDir = (
  flag: string | undefined,
  shell: Record<string, string | undefined>,
  released: boolean = RELEASE_VERSION !== undefined,
): string => {
  const fromShell =
    shell["BIT_CONFIG_DIR"] === undefined || shell["BIT_CONFIG_DIR"] === ""
      ? undefined
      : shell["BIT_CONFIG_DIR"];
  if (flag === undefined && fromShell === undefined && !released) {
    throw new Refusal(
      "bit run from source needs --config-dir <folder> or BIT_CONFIG_DIR; it never falls back to ~/.bit, which is a release's",
    );
  }
  const home = shell["HOME"] ?? homedir();
  const chosen = flag ?? fromShell ?? join(home, ".bit");
  // The same resolver the server's loader uses for every path (`@bit/env`, review M1): a
  // relative folder against this shell's working directory, `~/…` against the home.
  const absolute = resolveSettingPath(chosen, { base: process.cwd(), home });
  if (absolute === undefined) {
    throw new Refusal(`${chosen} starts with ~, and HOME is not set`);
  }
  return absolute;
};

/** One installation's paths and settings, read from its `bit.env`. */
interface Installation {
  readonly configDir: string;
  readonly unit: string;
  readonly bitEnv: Record<string, string>;
  readonly settings: Settings<"port" | "windDownMs" | "huntRoot" | "host">;
  readonly roots: FleetRoots;
  readonly url: string;
}

const readBitEnv = (configDir: string): Record<string, string> => {
  const file = join(configDir, BIT_ENV_FILE);
  if (!existsSync(file)) return {};
  const parsed = parseBitEnv(readFileSync(file, "utf8"));
  if ("error" in parsed) {
    throw new Refusal(`${parsed.error}\n  (${file})`);
  }
  return parsed.values;
};

/**
 * The installation as `bit.env` describes it. Every catalogue variable is read through
 * `@bit/env` from the **composed** environment, so a malformed `bit.env` value is refused
 * here, with the server's own sentence, before anything is started.
 */
export const installation = (
  configDir: string,
  passPassword: boolean,
  shell: Record<string, string | undefined> = process.env,
  /** `start`'s refusal says bit did not start; every other command's says nothing was done. */
  starting = passPassword,
): Installation & { readonly environment: Record<string, string> } => {
  const bitEnv = readBitEnv(configDir);
  const environment = composeServiceEnvironment({
    shell,
    bitEnv,
    configDir,
    passPassword,
  });
  // A copy: the loader deletes secrets from what it reads. Every path in it resolves as
  // the service resolves it (`@bit/env`'s `paths.ts`, review M1): relative to the config
  // folder, never to this shell's working directory.
  const loaded = Effect.runSync(
    Effect.result(
      loadSettings(ALL_KEYS, {
        environment: { ...environment },
        released: true,
      }),
    ),
  );
  if (loaded._tag === "Failure") {
    throw new Refusal(
      settingsRefusal(loaded.failure.problems, configDir, starting),
    );
  }
  const settings = loaded.success;
  return {
    configDir,
    unit: unitName(configDir),
    bitEnv,
    settings,
    roots: { configDir, huntRoot: settings.huntRoot },
    url: `http://127.0.0.1:${String(settings.port)}`,
    environment,
  };
};

/**
 * A malformed `bit.env` value, said for the command that met it (fus review n5): `bit
 * status` used to say "bit did not start", which it never tries to. Each problem keeps the
 * server's own words and gains the line of `bit.env` that set it.
 */
const settingsRefusal = (
  problems: readonly EnvironmentProblem[],
  configDir: string,
  starting: boolean,
): string => {
  const file = join(configDir, BIT_ENV_FILE);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = renderProblems(problems)
    .split("\n")
    .slice(1)
    .map((line, index) => {
      const name = problems[index]?.name;
      const at = name === undefined ? undefined : lineSetting(text, name);
      return at === undefined ? line : `${line} (bit.env line ${String(at)})`;
    });
  return [
    `${starting ? "bit did not start" : "nothing was done"}: ${file} holds a value bit cannot read.`,
    ...lines,
  ].join("\n");
};

/** This file, as the service should run it: the installed `dist/bit.js`, resolved. */
const entryPath = (): string => {
  const entry = process.argv[1];
  if (entry === undefined)
    throw new Refusal("cannot tell where bit is installed");
  try {
    return realpathSync(entry);
  } catch {
    return resolve(entry);
  }
};

/** Writes the commented `bit.env` template on first start, mode 0600. */
const ensureConfigDir = (configDir: string, host: Host): void => {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, BIT_ENV_FILE);
  if (!existsSync(file)) {
    writeFileSync(file, bitEnvTemplate(), { mode: 0o600 });
    host.out(`wrote ${file}: every setting, commented out`);
  }
};

/**
 * Starts the service and waits for its health route. A start that fails says why at once:
 * `systemd-run` refused, or the service exited while starting (release review n3) — then
 * with its exit status, its restarts stopped, and the hand-off file it was given deleted
 * (L2), so a password typed for it is never left to be applied later without a word.
 */
export const start = async (
  configDir: string,
  host: Host = liveHost,
): Promise<void> => {
  ensureConfigDir(configDir, host);
  const install = installation(configDir, true, host.shell);
  if (isRunning(host.unitStatus(install.unit))) {
    const answer = await host.health(install.url);
    const running = `bit is already running (${install.unit}) at ${install.url}${answer?.version === undefined || answer.version === null ? "" : `, version ${answer.version}`}`;
    // A password typed for this start would otherwise be dropped without a word (fus
    // review L5): a running server reads BIT_PASSWORD only as it starts.
    const typed = host.shell["BIT_PASSWORD"];
    if (typed !== undefined && typed !== "") {
      // The password already stored changes nothing, so there is nothing to refuse (lan
      // review n1).
      const stored = await Effect.runPromise(
        storedPasswordHash(join(configDir, CONTROL_FILE)),
      );
      if (
        stored !== undefined &&
        (await Bun.password.verify(typed, stored).catch(() => false))
      ) {
        host.out(
          `${running}; BIT_PASSWORD is the password it already has, so nothing changes`,
        );
        return;
      }
      throw new Refusal(
        `${running}, so the password in BIT_PASSWORD was not applied: bit reads it only when it starts. To apply it: bit stop, then BIT_PASSWORD=… bit start`,
      );
    }
    host.out(running);
    return;
  }
  // The addresses the server will bind, BIT_HOST's included (round "lan"). An address this
  // machine does not have is no reason not to start (lan review L3): the server listens on
  // loopback, says so, and binds the address when it appears; the lines after the start say
  // it from the server's own answer.
  const bind = await checkBind(install.settings.port, install.settings.host);
  if (bind === "in-use") {
    throw new Refusal(
      `port ${String(install.settings.port)} is in use${install.settings.host === undefined ? "" : ` on ${install.settings.host} or loopback`}, so bit was not started. Stop what holds it, or set PORT in ${join(configDir, BIT_ENV_FILE)}.`,
    );
  }
  const settingPassword = install.environment["BIT_PASSWORD"] !== undefined;
  const leftover = leftoverHandOff(configDir);
  if (leftover !== undefined && !settingPassword) throw new Refusal(leftover);
  // The password goes over in a file the server deletes once it is stored, not as a unit
  // variable systemd keeps.
  const environment = handOffPassword(configDir, install.environment);
  const names = Object.keys(environment).sort();
  /** After a failed start: the file this start wrote goes, and the operator is told. */
  const notStored = (): string =>
    settingPassword && discardHandedOffPassword(configDir)
      ? "\nThe password you set was not stored; set it again with the next start: BIT_PASSWORD=… bit start"
      : "";
  const startedAt = host.now();
  const launched = host.systemdRun(
    systemdRunArguments({
      unit: install.unit,
      configDir,
      names,
      windDownMs: install.settings.windDownMs,
      bun: process.execPath,
      entry: entryPath(),
    }),
    environment,
  );
  if (launched.status !== 0) {
    throw new Refusal(
      `systemd-run could not start ${install.unit}: ${launched.stderr}${notStored()}`,
    );
  }
  const deadline = startedAt + HEALTH_WAIT_MS;
  let answer: HealthAnswer | undefined;
  let exited = false;
  while (host.now() < deadline) {
    answer = await host.health(install.url);
    if (answer?.status === "ok") break;
    const unit = host.unitStatus(install.unit);
    // Gone (`--collect` unloads a unit that exited) or restarted by systemd: either way
    // its first run ended, and waiting out the minute would only hide why.
    if (!isRunning(unit) || unit.restarts > 0) {
      exited = true;
      break;
    }
    await host.sleep(500);
  }
  if (
    answer?.status !== "ok" ||
    (RELEASE_VERSION !== undefined && answer.version !== RELEASE_VERSION)
  ) {
    if (answer?.status === "ok") {
      host.err(
        `something answered on ${install.url}, but not this bit (version ${String(answer.version)}, expected ${VERSION})`,
      );
    } else if (exited) {
      // A restart would fail the same way while this says it failed: stopped instead.
      const restarting = isRunning(host.unitStatus(install.unit));
      if (restarting) host.stopUnit(install.unit);
      const status = host.exitStatus(install.unit, startedAt);
      host.err(
        `bit exited${status === undefined ? "" : ` with status ${String(status)}`} while starting (${install.unit})${restarting ? ", and its restarts were stopped" : ""}. The last lines of its log:`,
      );
    } else {
      host.err(
        `bit did not answer on ${install.url} within ${String(HEALTH_WAIT_MS / 1000)} s and is still starting (${install.unit}: ${host.unitStatus(install.unit).active}). The last lines of its log:`,
      );
    }
    host.err(host.journal(install.unit, 30, startedAt));
    // Still starting, the service may yet store the password, and deletes the file then
    // (fus review n3): said, so the operator knows which password to expect.
    const pending =
      !exited && settingPassword
        ? "\nThe password you set is waiting in the hand-off file: bit stores it if it comes up, and it then replaces the stored one."
        : "";
    const lost = exited ? notStored() : pending;
    throw new Refusal(`see: journalctl --user -u ${install.unit}${lost}`);
  }
  host.out(`bit ${answer.version ?? VERSION} is running at ${install.url}`);
  for (const line of await boundLines(install, host)) host.out(line);
  host.out(`  service ${install.unit}; data in ${configDir}`);
  const passwordFile = join(configDir, FIRST_PASSWORD_FILE);
  if (existsSync(passwordFile)) {
    const password = readFileSync(passwordFile, "utf8").trim();
    unlinkSync(passwordFile);
    host.out("");
    host.out("  the browser password generated for this installation:");
    host.out("");
    host.out(`      ${password}`);
    host.out("");
    host.out(
      "  it is shown once and not kept. To set another: BIT_PASSWORD=… bit stop && bit start",
    );
  }
};

/**
 * The network lines for a running server, from what it bound (lan review L4): its own
 * loopback-only answer. A server too old to give one is described from `bit.env`, as
 * before.
 */
const boundLines = async (
  install: Installation,
  host: Host,
): Promise<readonly string[]> => {
  const listening = await host.listening(install.url);
  return listening === undefined
    ? networkLines(install.settings.host, install.settings.port)
    : listeningLines(listening, install.settings.host);
};

/** What `status` says of the network when bit is not running: only what `bit.env` asks for. */
const configuredLines = (install: Installation): readonly string[] => {
  const configured = install.settings.host;
  return configured === undefined || configured === "127.0.0.1"
    ? []
    : [
        `  on the network: BIT_HOST=${configured} in bit.env, from the next start; bit is not running`,
      ];
};

/** Says what a stop would interrupt and asks, unless `--yes`. `false`: not confirmed. */
const confirmStop = async (
  install: Installation,
  yes: boolean,
  host: Host,
): Promise<boolean> => {
  const activity = await runningActivity(install.roots);
  if (activity.goals === 0 && activity.agents === 0) return true;
  host.out(
    `${String(activity.goals)} goal(s) running and ${String(activity.agents)} agent process(es) held by bit. Stopping winds them down; they continue after the next start.`,
  );
  if (yes) return true;
  return host.confirm("stop bit?");
};

export const stop = async (
  configDir: string,
  yes: boolean,
  host: Host = liveHost,
): Promise<"stopped" | "not-running" | "declined"> => {
  const install = installation(configDir, false, host.shell);
  if (!isRunning(host.unitStatus(install.unit))) {
    host.out(`bit is not running (${install.unit})`);
    return "not-running";
  }
  if (!(await confirmStop(install, yes, host))) {
    host.out("not stopped");
    return "declined";
  }
  const stopped = host.stopUnit(install.unit);
  if (stopped.status !== 0) {
    throw new Refusal(
      `systemctl could not stop ${install.unit}: ${stopped.stderr}`,
    );
  }
  host.out(`bit stopped (${install.unit})`);
  return "stopped";
};

const newest = (backups: readonly Backup[]): Backup | undefined => backups[0];

/**
 * A version as a sentence says it (fus review n2): `v1.2.0`; `unknown` is the data of a
 * folder no release had run in, and `source` the CLI run from source — neither is a
 * version, and "vunknown" read as one.
 */
const versionLabel = (version: string): string =>
  version === UNKNOWN_VERSION
    ? "data from before any release ran here"
    : version === "source"
      ? "bit run from source"
      : `v${version}`;

/** What a backup holds, for its kind: an upgrade's from→to, a manual copy's data. */
export const backupFrom = (backup: Backup): string => {
  const { reason, fromVersion, toVersion } = backup.manifest;
  const from =
    fromVersion === UNKNOWN_VERSION
      ? versionLabel(fromVersion)
      : `data from v${fromVersion}`;
  return reason === "upgrade"
    ? `before ${versionLabel(toVersion)} ran on ${from}`
    : `a copy of ${from}, taken by ${versionLabel(toVersion)}`;
};

/** Running or not, and where: every folder as the service resolves it (review M1). */
export const status = async (
  configDir: string,
  host: Host = liveHost,
): Promise<void> => {
  const install = installation(configDir, false, host.shell);
  const unit = host.unitStatus(install.unit);
  const state = unit.active;
  const answer = isRunning(unit) ? await host.health(install.url) : undefined;
  const backups = await Effect.runPromise(
    Effect.orElseSucceed(listBackups(configDir), () => []),
  );
  const last = newest(backups);
  const lines = [
    `bit: ${state === "active" ? "running" : state}${answer === undefined ? "" : answer.status === "ok" ? ", healthy" : ""} (${install.unit})`,
    `  version:   ${answer?.version ?? `${VERSION} installed`}${state === "active" ? "" : `; last ran here: ${lastRunVersion(configDir).version}`}`,
    `  url:       ${install.url}`,
    ...(answer === undefined
      ? configuredLines(install)
      : await boundLines(install, host)),
    `  config:    ${configDir}`,
    `  targets:   ${install.roots.huntRoot}`,
    `  up since:  ${state === "active" && unit.since !== "" ? unit.since : "-"}`,
    `  last backup: ${last === undefined ? "none" : `${last.directory} (${last.manifest.reason}, ${last.manifest.createdAt})`}`,
  ];
  host.out(lines.join("\n"));
};

const logs = (configDir: string, follow: boolean): number => {
  const unit = unitName(configDir);
  const shown = Bun.spawnSync(
    [
      "journalctl",
      "--user",
      "-u",
      unit,
      "--no-pager",
      ...(follow ? ["-f"] : []),
    ],
    { env: process.env, stdio: ["inherit", "inherit", "inherit"] },
  );
  // `null` when a signal ended it: Ctrl-C is how `-f` is meant to end.
  return shown.exitCode ?? 0;
};

const open = async (
  configDir: string,
  host: Host = liveHost,
): Promise<void> => {
  const install = installation(configDir, false, host.shell);
  for (const line of await boundLines(install, host)) host.out(line);
  try {
    const opened = Bun.spawnSync(["xdg-open", install.url], {
      env: process.env,
      stdout: "ignore",
      stderr: "ignore",
    });
    if (opened.exitCode === 0) {
      console.log(`opened ${install.url}`);
      return;
    }
  } catch {
    // No xdg-open: say the URL instead.
  }
  console.log(install.url);
};

export const backup = async (
  configDir: string,
  host: Host = liveHost,
): Promise<Backup> => {
  const install = installation(configDir, false, host.shell);
  const taken = await Effect.runPromise(
    takeBackup({
      roots: install.roots,
      reason: "manual",
      fromVersion: lastRunVersion(configDir).version,
      toVersion: VERSION,
      now: new Date(),
    }),
  );
  host.out(
    `backed up ${String(taken.manifest.files.length)} database(s) into ${taken.directory}`,
  );
  return taken;
};

/**
 * A backup as the operator named it: a bare name is a folder under `<configDir>/backups/`
 * whatever the shell's folder (release review n5); a name with a slash is a path, relative
 * to the shell's folder.
 */
export const backupDirectory = (configDir: string, named: string): string =>
  named.includes("/")
    ? resolve(named)
    : join(configDir, BACKUPS_DIRECTORY, named);

/**
 * Puts a backup back. Every spelling of a backup — its bare name, a path, a symlink to it —
 * is read the same way (`readBackup` resolves it, review L3), refused before anything about
 * it is printed when it is not this installation's (n6), and then always described and
 * confirmed, unless `--yes`.
 */
export const restore = async (
  configDir: string,
  named: string | undefined,
  yes: boolean,
  host: Host = liveHost,
): Promise<"restored" | "declined"> => {
  const install = installation(configDir, false, host.shell);
  if (named === undefined) {
    const backups = await Effect.runPromise(listBackups(configDir));
    throw new Refusal(
      backups.length === 0
        ? `name a backup to restore; ${join(configDir, BACKUPS_DIRECTORY)} holds none`
        : `name a backup to restore, one of:\n${backups.map((one) => `  ${one.directory.split("/").at(-1) ?? ""}  (${one.manifest.reason}, ${backupFrom(one)}, ${one.manifest.createdAt})`).join("\n")}`,
    );
  }
  if (isRunning(host.unitStatus(install.unit))) {
    throw new Refusal(
      `bit is running (${install.unit}), so nothing was restored. Stop it first: bit stop`,
    );
  }
  const read = await Effect.runPromise(
    Effect.result(readBackup(install.roots, backupDirectory(configDir, named))),
  );
  if (read._tag === "Failure") throw new Refusal(read.failure.reason);
  const found = read.success;
  const changed = await Effect.runPromise(
    changedSinceBackup(install.roots, found.manifest),
  );
  host.out(
    `restoring ${found.directory}: taken ${found.manifest.createdAt} (${found.manifest.reason}), ${backupFrom(found)}`,
  );
  if (changed.length > 0) {
    host.out(
      "these databases were written after the backup; what was done since (agent sessions, findings, targets created since) will not be known to the restored databases:",
    );
    for (const path of changed) host.out(`  ${path}`);
  }
  const from = found.manifest.fromVersion;
  if (from !== VERSION) {
    host.out(
      from === UNKNOWN_VERSION
        ? `the backup holds data from before any release ran here; ${versionLabel(VERSION)} is installed, so the next start migrates it forward again if it needs to (taking a fresh backup first).`
        : `the backup holds data from v${from}; ${versionLabel(VERSION)} is installed, so the next start migrates it forward again (taking a fresh backup first). To go back to v${from} instead: bit upgrade releases/bit-${from}.tgz after this restore.`,
    );
  }
  // A password change is how the operator throws out a device; a restore that brings an
  // older password back undoes it, so it is said before the question (lan review n2).
  if (found.manifest.files.some((file) => file.path === CONTROL_FILE)) {
    const [now, then] = await Promise.all([
      Effect.runPromise(storedPasswordHash(join(configDir, CONTROL_FILE))),
      Effect.runPromise(
        storedPasswordHash(join(found.directory, CONTROL_FILE)),
      ),
    ]);
    if (now !== undefined && then === undefined) {
      host.out(
        "the backup holds no server password: the next start generates a new one and prints it once.",
      );
    } else if (now !== undefined && then !== now) {
      host.out(
        "the backup holds a different server password from the one in use now: after the restore, the password from the time of the backup applies again. To keep today's instead: BIT_PASSWORD=… bit start after the restore.",
      );
    }
  }
  if (!yes && !(await host.confirm("restore it?"))) {
    host.out("nothing was restored");
    return "declined";
  }
  const restored = await Effect.runPromise(
    Effect.result(
      restoreBackup({
        roots: install.roots,
        backupDirectory: found.directory,
        now: new Date(),
      }),
    ),
  );
  if (restored._tag === "Failure") throw new Refusal(restored.failure.reason);
  host.out(
    `restored. The databases it replaced are in ${restored.success.movedAsideTo}`,
  );
  if (restored.success.sessionsEnded !== undefined) {
    // Round "lan": the backup's own sessions are not brought back (`backups.ts`).
    host.out(
      `every browser signs in again: the ${String(restored.success.sessionsEnded)} browser session(s) the backup held were ended, and sessions made since are not in it`,
    );
  }
  return "restored";
};

const upgrade = async (
  configDir: string,
  file: string | undefined,
  yes: boolean,
  host: Host,
): Promise<"upgraded" | "declined"> => {
  if (file === undefined || !existsSync(file) || !statSync(file).isFile()) {
    throw new Refusal(
      `bit upgrade needs a package file: bit upgrade releases/bit-<version>.tgz`,
    );
  }
  const stopped = await stop(configDir, yes, host);
  if (stopped === "declined") return "declined";
  const added = Bun.spawnSync([process.execPath, "add", "-g", resolve(file)], {
    env: process.env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (added.exitCode !== 0) {
    throw new Refusal(
      `bun add -g ${file} failed; bit was ${stopped === "stopped" ? "stopped and not restarted" : "not started"}`,
    );
  }
  // The new package's own `bit start`, so the version just installed is what starts.
  const started = Bun.spawnSync(
    [process.execPath, entryPath(), "start", "--config-dir", configDir],
    { env: process.env, stdio: ["inherit", "inherit", "inherit"] },
  );
  if (started.exitCode !== 0) process.exit(started.exitCode);
  return "upgraded";
};

/**
 * The server in the foreground: the composed environment becomes this process's, then the
 * bundled server (`main.js` beside this file) is imported, and runs until it is stopped.
 * From source, the server's `main.ts`.
 */
export const serve = async (
  configDir: string,
  /** The server module to run; tests pass their own (fus review S-L3). */
  serverModule?: string,
): Promise<void> => {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const install = installation(configDir, true);
  for (const name of Object.keys(process.env)) {
    if (!(name in install.environment)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(install.environment)) {
    process.env[name] = value;
  }
  // What `bit start` handed off wins: it is what the operator just typed. The server
  // deletes the file once the hash is stored (`passwordHandoff.ts`).
  const handedOff = readHandedOffPassword(configDir);
  if (handedOff !== undefined) process.env["BIT_PASSWORD"] = handedOff;
  // Read, not taken: a start that fails before the hash is stored must leave the file
  // for the next one, and `bit start` reports it as not stored (fus review S-L3).
  const bundled = join(dirname(entryPath()), "main.js");
  const main =
    serverModule ??
    (existsSync(bundled)
      ? bundled
      : join(import.meta.dir, "..", "..", "server", "src", "main.ts"));
  await import(main);
};

export const main = async (
  argv: readonly string[],
  host: Host = liveHost,
): Promise<number> => {
  const options = parseArguments(argv);
  switch (options.command) {
    case undefined:
    case "help":
      console.log(USAGE);
      return options.command === undefined ? 1 : 0;
    case "--version":
      console.log(VERSION);
      return 0;
  }
  const configDir = resolveConfigDir(options.configDir, host.shell);
  // From source, never an installed bit's folder (release review L8; `release.ts`).
  const releaseFolder = sourceRunRefusal(configDir);
  if (releaseFolder !== undefined) throw new Refusal(releaseFolder);
  switch (options.command) {
    case "start":
      await start(configDir, host);
      return 0;
    case "stop":
      return (await stop(configDir, options.yes, host)) === "declined"
        ? DECLINED_STATUS
        : 0;
    case "status":
      await status(configDir, host);
      return 0;
    case "logs":
      return logs(configDir, options.follow);
    case "open":
      await open(configDir, host);
      return 0;
    case "serve":
      await serve(configDir);
      return 0;
    case "backup":
      await backup(configDir, host);
      return 0;
    case "restore":
      return (await restore(
        configDir,
        options.operands[0],
        options.yes,
        host,
      )) === "declined"
        ? DECLINED_STATUS
        : 0;
    case "upgrade":
      return (await upgrade(
        configDir,
        options.operands[0],
        options.yes,
        host,
      )) === "declined"
        ? DECLINED_STATUS
        : 0;
    default:
      throw new Refusal(`unknown command ${options.command}\n\n${USAGE}`);
  }
};

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(error.message);
      process.exit(error.status);
    }
    throw error;
  }
}
