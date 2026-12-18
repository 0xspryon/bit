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
import { dirname, isAbsolute, join, resolve } from "node:path";

import { ALL_KEYS, loadSettings, type Settings } from "@bit/env";
import {
  BACKUPS_DIRECTORY,
  changedSinceBackup,
  lastRunVersion,
  listBackups,
  restoreBackup,
  takeBackup,
  type Backup,
  type FleetRoots,
} from "@bit/server/backups";
import { FIRST_PASSWORD_FILE, RELEASE_VERSION } from "@bit/server/release";
import { Effect } from "effect";

import { runningActivity } from "./activity";
import { BIT_ENV_FILE, bitEnvTemplate, parseBitEnv } from "./bitEnv";
import { handOffPassword, takeHandedOffPassword } from "./passwordHandoff";
import { composeServiceEnvironment } from "./environment";
import { portInUse } from "./port";
import { systemdRunArguments, unitName } from "./unit";

/** What `--version` says, and what a backup is labelled with, from source. */
const VERSION = RELEASE_VERSION ?? "source";
const HEALTH_WAIT_MS = 60_000;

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
                    put a backup's databases back (the server must be stopped)
  upgrade <file.tgz> [--yes]
                    stop, install the package with bun add -g, start
  --version         the installed version

The installation is --config-dir, else $BIT_CONFIG_DIR, else ~/.bit.`;

interface Options {
  readonly command: string | undefined;
  readonly operands: readonly string[];
  readonly configDir: string | undefined;
  readonly yes: boolean;
  readonly follow: boolean;
}

/** Thrown for a refusal: printed as the sentence, exit 1 (or the given status). */
class Refusal extends Error {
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
  const chosen = flag ?? fromShell ?? join(shell["HOME"] ?? homedir(), ".bit");
  const absolute = isAbsolute(chosen) ? chosen : resolve(chosen);
  return absolute.length > 1 ? absolute.replace(/\/+$/u, "") : absolute;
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

/** `active`, `activating`, `inactive`, `failed`…; `inactive` for a unit systemd does not know. */
const unitState = (unit: string): string => {
  const shown = capture([
    "systemctl",
    "--user",
    "show",
    "-p",
    "ActiveState",
    "--value",
    unit,
  ]);
  const state = shown.stdout.trim();
  return state === "" ? "inactive" : state;
};

const isRunning = (unit: string): boolean =>
  ["active", "activating", "reloading", "deactivating"].includes(
    unitState(unit),
  );

/** One installation's paths and settings, read from its `bit.env`. */
interface Installation {
  readonly configDir: string;
  readonly unit: string;
  readonly bitEnv: Record<string, string>;
  readonly settings: Settings<"port" | "windDownMs" | "huntRoot">;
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
const installation = (
  configDir: string,
  passPassword: boolean,
): Installation & { readonly environment: Record<string, string> } => {
  const bitEnv = readBitEnv(configDir);
  const environment = composeServiceEnvironment({
    shell: process.env,
    bitEnv,
    configDir,
    passPassword,
  });
  // A copy: the loader deletes secrets from what it reads.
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
      `${loaded.failure.message}\n  (the values come from ${join(configDir, BIT_ENV_FILE)})`,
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

/** One line from stdin; `undefined` at its end. */
const readLine = async (): Promise<string | undefined> => {
  for await (const line of console) return line;
  return undefined;
};

/** Asks `question [y/N]`; anything but y/yes is no, and so is a closed stdin. */
const confirm = async (question: string): Promise<boolean> => {
  process.stdout.write(`${question} [y/N] `);
  const answer = (await readLine())?.trim().toLowerCase();
  return answer === "y" || answer === "yes";
};

interface HealthAnswer {
  readonly status: string;
  readonly version: string | null;
}

const health = async (url: string): Promise<HealthAnswer | undefined> => {
  try {
    const response = await fetch(`${url}/api/v1/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return undefined;
    return (await response.json()) as HealthAnswer;
  } catch {
    return undefined;
  }
};

const journal = (unit: string, lines: number): string =>
  capture([
    "journalctl",
    "--user",
    "-u",
    unit,
    "-n",
    String(lines),
    "--no-pager",
  ]).stdout;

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
const ensureConfigDir = (configDir: string): void => {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, BIT_ENV_FILE);
  if (!existsSync(file)) {
    writeFileSync(file, bitEnvTemplate(), { mode: 0o600 });
    console.log(`wrote ${file}: every setting, commented out`);
  }
};

const start = async (configDir: string): Promise<void> => {
  ensureConfigDir(configDir);
  const install = installation(configDir, true);
  if (isRunning(install.unit)) {
    const answer = await health(install.url);
    console.log(
      `bit is already running (${install.unit}) at ${install.url}${answer?.version === undefined || answer.version === null ? "" : `, version ${answer.version}`}`,
    );
    return;
  }
  if (await portInUse(install.settings.port)) {
    throw new Refusal(
      `port ${String(install.settings.port)} is in use, so bit was not started. Stop what holds it, or set PORT in ${join(configDir, BIT_ENV_FILE)}.`,
    );
  }
  // The password goes over in a file `serve` deletes, not as a unit variable systemd keeps.
  const environment = handOffPassword(configDir, install.environment);
  const names = Object.keys(environment).sort();
  const launched = Bun.spawnSync(
    [
      "systemd-run",
      ...systemdRunArguments({
        unit: install.unit,
        configDir,
        names,
        windDownMs: install.settings.windDownMs,
        bun: process.execPath,
        entry: entryPath(),
      }),
    ],
    { env: environment, stdout: "pipe", stderr: "pipe" },
  );
  if (launched.exitCode !== 0) {
    throw new Refusal(
      `systemd-run could not start ${install.unit}: ${launched.stderr.toString().trim()}`,
    );
  }
  const deadline = Date.now() + HEALTH_WAIT_MS;
  let answer: HealthAnswer | undefined;
  while (Date.now() < deadline) {
    answer = await health(install.url);
    if (answer?.status === "ok") break;
    if (!isRunning(install.unit)) break;
    await Bun.sleep(500);
  }
  if (
    answer?.status !== "ok" ||
    (RELEASE_VERSION !== undefined && answer.version !== RELEASE_VERSION)
  ) {
    console.error(
      answer?.status === "ok"
        ? `something answered on ${install.url}, but not this bit (version ${String(answer.version)}, expected ${VERSION})`
        : `bit did not come up on ${install.url} within ${String(HEALTH_WAIT_MS / 1000)} s (${install.unit}: ${unitState(install.unit)}). The last lines of its log:`,
    );
    console.error(journal(install.unit, 30));
    throw new Refusal(`see: journalctl --user -u ${install.unit}`);
  }
  console.log(`bit ${answer.version ?? VERSION} is running at ${install.url}`);
  console.log(`  service ${install.unit}; data in ${configDir}`);
  const passwordFile = join(configDir, FIRST_PASSWORD_FILE);
  if (existsSync(passwordFile)) {
    const password = readFileSync(passwordFile, "utf8").trim();
    unlinkSync(passwordFile);
    console.log("");
    console.log("  the browser password generated for this installation:");
    console.log("");
    console.log(`      ${password}`);
    console.log("");
    console.log(
      "  it is shown once and not kept. To set another: BIT_PASSWORD=… bit stop && bit start",
    );
  }
};

/** Says what a stop would interrupt and asks, unless `--yes`. `false`: not confirmed. */
const confirmStop = async (
  install: Installation,
  yes: boolean,
): Promise<boolean> => {
  const activity = await runningActivity(install.roots);
  if (activity.goals === 0 && activity.agents === 0) return true;
  console.log(
    `${String(activity.goals)} goal(s) running and ${String(activity.agents)} agent process(es) held by bit. Stopping winds them down; they continue after the next start.`,
  );
  if (yes) return true;
  return confirm("stop bit?");
};

const stop = async (
  configDir: string,
  yes: boolean,
): Promise<"stopped" | "not-running" | "declined"> => {
  const install = installation(configDir, false);
  if (!isRunning(install.unit)) {
    console.log(`bit is not running (${install.unit})`);
    return "not-running";
  }
  if (!(await confirmStop(install, yes))) {
    console.log("not stopped");
    return "declined";
  }
  const stopped = capture(["systemctl", "--user", "stop", install.unit]);
  if (stopped.status !== 0) {
    throw new Refusal(
      `systemctl could not stop ${install.unit}: ${stopped.stderr.trim()}`,
    );
  }
  console.log(`bit stopped (${install.unit})`);
  return "stopped";
};

const newest = (backups: readonly Backup[]): Backup | undefined => backups[0];

const status = async (configDir: string): Promise<void> => {
  const install = installation(configDir, false);
  const state = unitState(install.unit);
  const answer = isRunning(install.unit)
    ? await health(install.url)
    : undefined;
  const since = capture([
    "systemctl",
    "--user",
    "show",
    "-p",
    "ActiveEnterTimestamp",
    "--value",
    install.unit,
  ]).stdout.trim();
  const backups = await Effect.runPromise(
    Effect.orElseSucceed(listBackups(configDir), () => []),
  );
  const last = newest(backups);
  const lines = [
    `bit: ${state === "active" ? "running" : state}${answer === undefined ? "" : answer.status === "ok" ? ", healthy" : ""} (${install.unit})`,
    `  version:   ${answer?.version ?? `${VERSION} installed`}${state === "active" ? "" : `; last ran here: ${lastRunVersion(configDir).version}`}`,
    `  url:       ${install.url}`,
    `  config:    ${configDir}`,
    `  targets:   ${install.roots.huntRoot}`,
    `  up since:  ${state === "active" && since !== "" ? since : "-"}`,
    `  last backup: ${last === undefined ? "none" : `${last.directory} (${last.manifest.reason}, ${last.manifest.createdAt})`}`,
  ];
  console.log(lines.join("\n"));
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
  return shown.exitCode;
};

const open = (configDir: string): void => {
  const install = installation(configDir, false);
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

const backup = async (configDir: string): Promise<void> => {
  const install = installation(configDir, false);
  const taken = await Effect.runPromise(
    takeBackup({
      roots: install.roots,
      reason: "manual",
      fromVersion: lastRunVersion(configDir).version,
      toVersion: VERSION,
      now: new Date(),
    }),
  );
  console.log(
    `backed up ${String(taken.manifest.files.length)} database(s) into ${taken.directory}`,
  );
};

/** A backup named by folder (under `backups/`) or by path. */
const backupDirectory = (configDir: string, named: string): string => {
  const underBackups = join(configDir, BACKUPS_DIRECTORY, named);
  if (!named.includes("/") && existsSync(underBackups)) return underBackups;
  return resolve(named);
};

const restore = async (
  configDir: string,
  named: string | undefined,
  yes: boolean,
): Promise<void> => {
  const install = installation(configDir, false);
  if (named === undefined) {
    const backups = await Effect.runPromise(listBackups(configDir));
    throw new Refusal(
      backups.length === 0
        ? `name a backup to restore; ${join(configDir, BACKUPS_DIRECTORY)} holds none`
        : `name a backup to restore, one of:\n${backups.map((one) => `  ${one.directory.split("/").at(-1) ?? ""}  (${one.manifest.reason}, from v${one.manifest.fromVersion} to v${one.manifest.toVersion}, ${one.manifest.createdAt})`).join("\n")}`,
    );
  }
  if (isRunning(install.unit)) {
    throw new Refusal(
      `bit is running (${install.unit}), so nothing was restored. Stop it first: bit stop`,
    );
  }
  const directory = backupDirectory(configDir, named);
  const found = (await Effect.runPromise(listBackups(configDir))).find(
    (one) => one.directory === directory,
  );
  if (found !== undefined) {
    const changed = await Effect.runPromise(
      changedSinceBackup(install.roots, found.manifest),
    );
    console.log(
      `restoring ${directory}: taken ${found.manifest.createdAt} (${found.manifest.reason}), before v${found.manifest.toVersion} ran on data from v${found.manifest.fromVersion}`,
    );
    if (changed.length > 0) {
      console.log(
        "these databases were written after the backup; what was done since (agent sessions, findings, targets created since) will not be known to the restored databases:",
      );
      for (const path of changed) console.log(`  ${path}`);
    }
    if (found.manifest.fromVersion !== VERSION) {
      console.log(
        `the backup holds data from v${found.manifest.fromVersion}; v${VERSION} is installed, so the next start migrates it forward again (taking a fresh backup first). To go back to v${found.manifest.fromVersion} instead: bit upgrade releases/bit-${found.manifest.fromVersion}.tgz after this restore.`,
      );
    }
    if (!yes && !(await confirm("restore it?"))) {
      console.log("nothing was restored");
      return;
    }
  }
  // An unlisted folder is not a backup: `restoreBackup` refuses it with the sentence.
  const restored = await Effect.runPromise(
    Effect.result(
      restoreBackup({
        roots: install.roots,
        backupDirectory: directory,
        now: new Date(),
      }),
    ),
  );
  if (restored._tag === "Failure") throw new Refusal(restored.failure.reason);
  console.log(
    `restored. The databases it replaced are in ${restored.success.movedAsideTo}`,
  );
};

const upgrade = async (
  configDir: string,
  file: string | undefined,
  yes: boolean,
): Promise<void> => {
  if (file === undefined || !existsSync(file) || !statSync(file).isFile()) {
    throw new Refusal(
      `bit upgrade needs a package file: bit upgrade releases/bit-<version>.tgz`,
    );
  }
  const stopped = await stop(configDir, yes);
  if (stopped === "declined") return;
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
};

/**
 * The server in the foreground: the composed environment becomes this process's, then the
 * bundled server (`main.js` beside this file) is imported, and runs until it is stopped.
 * From source, the server's `main.ts`.
 */
const serve = async (configDir: string): Promise<void> => {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const install = installation(configDir, true);
  for (const name of Object.keys(process.env)) {
    if (!(name in install.environment)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(install.environment)) {
    process.env[name] = value;
  }
  // What `bit start` handed off wins: it is what the operator just typed.
  const handedOff = takeHandedOffPassword(configDir);
  if (handedOff !== undefined) process.env["BIT_PASSWORD"] = handedOff;
  const bundled = join(dirname(entryPath()), "main.js");
  const main = existsSync(bundled)
    ? bundled
    : join(import.meta.dir, "..", "..", "server", "src", "main.ts");
  await import(main);
};

export const main = async (argv: readonly string[]): Promise<number> => {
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
  const configDir = resolveConfigDir(options.configDir, process.env);
  switch (options.command) {
    case "start":
      await start(configDir);
      return 0;
    case "stop":
      return (await stop(configDir, options.yes)) === "declined" ? 1 : 0;
    case "status":
      await status(configDir);
      return 0;
    case "logs":
      return logs(configDir, options.follow);
    case "open":
      open(configDir);
      return 0;
    case "serve":
      await serve(configDir);
      return 0;
    case "backup":
      await backup(configDir);
      return 0;
    case "restore":
      await restore(configDir, options.operands[0], options.yes);
      return 0;
    case "upgrade":
      await upgrade(configDir, options.operands[0], options.yes);
      return 0;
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
