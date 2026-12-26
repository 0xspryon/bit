/**
 * One systemd **user scope** per agent process: a cgroup that holds the process and
 * everything it ever starts, so ending the session can end all of it (operator decision,
 * 2026-11-10, for Pi; slice 2 review M1; for Claude Code since bug-forge B fix 2).
 *
 * ## Why a cgroup, and why this one
 *
 * `ownedProcesses.ts` follows an agent's process tree through `/proc`, by parent and by
 * process group. A tool that detaches itself before the next look — Pi runs every bash call
 * as its own `bash -c` in a session of its own, and a call that only backgrounds a job
 * (`nohup sleep 777 &`) returns at once, its job reparented to the user's systemd — is not
 * reached, and survived End, server shutdown and the startup reaper (measured on Pi 1.5.2).
 * A cgroup is inherited by every child at `fork`, whatever it does to its parent, group or
 * session afterwards, so membership is the kernel's fact rather than a tracker's guess.
 *
 * **`systemd-run --user --scope`**, rather than asking the user manager over D-Bus
 * ourselves. In scope mode `systemd-run` asks the manager for a transient scope holding its
 * *own* pid, waits for the job, and then `exec`s the command in place. So:
 *
 * - the process this server spawned *is* the agent from the first instruction it runs: same
 *   pid (the owned-process record and its start-time identity stay true), same stdin, stdout
 *   and stderr pipes, **the same fd 3** (nothing is closed across the `exec`; measured), the
 *   agent's own process title, and its own exit code or signal;
 * - there is no window in which the agent runs outside the scope: it is moved before it
 *   starts, where a D-Bus `StartTransientUnit` naming an already-running pid would race its
 *   first `fork`. And Bun has no D-Bus client; this costs one `exec` (~25 ms, measured).
 * - the scope is the user manager's, not this server's: it lives in the user's `app.slice`,
 *   **outside the server's own cgroup**. A memory cap on the server's unit no longer covers
 *   the agent (that is what {@link scopedCommand}'s `memoryMax` is for), and stopping the
 *   server's unit no longer kills its agents — the server's finalizers do on a `SIGTERM`;
 *   after a `SIGKILL` the scope's own watchers ({@link SCOPE_SCRIPT}) end it, one when the
 *   server's pid goes and one when the agent's does, and the startup reaper
 *   ({@link reapUserScopes}) is left only a scope whose watchers were themselves killed.
 *
 * The command `systemd-run` `exec`s is a short `/bin/sh` that starts that watcher and then
 * `exec`s the agent, so every property above holds of the agent itself
 * ({@link SCOPE_SCRIPT} says why and how).
 *
 * `--expand-environment=no` is load-bearing: by default `systemd-run` expands `$NAME` in the
 * command line (measured: `$$` became `$`), and an agent's arguments carry operator text.
 *
 * Nothing secret goes through here. The agent's credential is on fd 3, which `systemd-run`
 * passes on untouched and never reads; a scope has no `Environment=`, and the unit's
 * description is set, so `systemctl --user show` shows neither the environment nor the
 * command line.
 *
 * ## Stopping, and what is ours
 *
 * Unit names are `bit-pi-<server>-<session>-<nonce>.scope` (Pi) and
 * `bit-cc-<server>-<session>-<nonce>.scope` (Claude Code, bug-forge B fix 2). `<server>` is a short hash of
 * this installation's fleet root ({@link serverScopeId}), so the several bit servers on one
 * machine (worktrees, data folders) never list or stop each other's scopes; `<nonce>` is per
 * process, so a session resumed while its previous process is still being stopped never
 * collides with it.
 *
 * A live scope is stopped through its cgroup files, not `systemctl`: `cgroup.procs` for a
 * `SIGTERM` to every member and `cgroup.kill` for the `SIGKILL` (the kernel kills the whole
 * subtree atomically, a process forking meanwhile included), `cgroup.events`'s `populated`
 * for "is anything left". All synchronous and spawn-free, so they fit `stopOwnedChild`'s
 * poll loop as a {@link ProcessTree}. Once empty, the user manager unloads the scope by
 * itself; one that ended `failed` (an OOM kill) is cleared with `reset-failed`.
 *
 * **Not a sandbox.** The user owns the cgroup tree the user manager delegates, so a process
 * that means to can move itself out (`echo $$ > …/app.slice/cgroup.procs`), and an agent's
 * shell can ask the user manager for a unit of its own (`systemd-run --user …`, which finds
 * the user bus at `/run/user/$UID/bus` even without `DBUS_SESSION_BUS_ADDRESS`): that unit
 * is outside this scope and survives End and the reaper (verified, pi-cgroup review). This
 * contains what an agent leaves running by accident, as the tree tracker did, without its
 * gaps; containing a deliberate escape needs a sandbox without the user bus (e.g. bwrap).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { Duration, Effect } from "effect";

import { parentOf, type ProcessTree, type TreeLook } from "./ownedProcesses";

/** Where the unified cgroup hierarchy is mounted. */
const CGROUP_ROOT = "/sys/fs/cgroup";

/** Every Pi scope of every bit server starts with this: `systemctl --user list-units 'bit-pi-*'`. */
export const PI_SCOPE_PREFIX = "bit-pi-";

/** Every Claude Code scope of every bit server starts with this (bug-forge B fix 2). */
export const CLAUDE_CODE_SCOPE_PREFIX = "bit-cc-";

/**
 * How long the user manager gives a scope's processes after `SIGTERM` when *it* stops the
 * scope (the reaper's `systemctl stop`), before `SIGKILL`. Its default is 90 s.
 */
const STOP_TIMEOUT = "3s";

/** How long one `systemctl`/`systemd-run` call may take. */
const COMMAND_TIMEOUT: Duration.Input = "15 seconds";

/**
 * A short, stable id for one installation: the first 12 hex digits of the SHA-256 of its
 * config folder (`BIT_CONFIG_DIR`), resolved. Two servers on two config folders get two ids;
 * the same folder after a restart gets the same one, which is what lets the reaper find what
 * a killed run left. (It was the fleet root before the release split the two; with
 * `BIT_CONFIG_DIR` set to the old fleet root the id is unchanged.)
 */
export const serverScopeId = (configDir: string): string => {
  let path: string;
  try {
    path = realpathSync(configDir);
  } catch {
    // Not created yet: the resolved spelling is what the first boot will create.
    path = resolve(configDir);
  }
  return createHash("sha256").update(path).digest("hex").slice(0, 12);
};

/** The prefix of every Pi scope one installation starts: `bit-pi-<server>-`. */
export const piScopePrefix = (serverId: string): string =>
  `${PI_SCOPE_PREFIX}${serverId}-`;

/** The prefix of every Claude Code scope one installation starts: `bit-cc-<server>-`. */
export const claudeCodeScopePrefix = (serverId: string): string =>
  `${CLAUDE_CODE_SCOPE_PREFIX}${serverId}-`;

/**
 * The same probe's answer under another prefix: one probe at startup decides for every
 * driver, and each driver names its scopes with its own prefix, so a listing of one never
 * shows the other's.
 */
export const withScopePrefix = (
  availability: ScopeAvailability,
  prefix: string,
): ScopeAvailability =>
  availability._tag === "available"
    ? { _tag: "available", scopes: { ...availability.scopes, prefix } }
    : availability;

/** What a working probe found: everything a scope needs, decided once at startup. */
export interface UserScopes {
  /** Every unit this server starts begins with it, and no other server's does. */
  readonly prefix: string;
  /**
   * The cgroup the user manager makes scopes in, relative to the cgroup root (measured:
   * `/user.slice/user-<uid>.slice/user@<uid>.service/app.slice`). A scope's own cgroup is
   * this plus its unit name.
   */
  readonly slice: string;
  /** Whether the memory controller can be given to a scope, so `MemoryMax` is enforced. */
  readonly memoryController: boolean;
}

/** Whether this server can contain its agents, and if not, why not in one sentence. */
export type ScopeAvailability =
  | { readonly _tag: "available"; readonly scopes: UserScopes }
  | { readonly _tag: "unavailable"; readonly reason: string };

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one short command to completion, bounded; fails with a sentence. */
const run = (
  file: string,
  args: readonly string[],
): Effect.Effect<Ran, string> =>
  Effect.callback<Ran, string>((resume) => {
    let child: ChildProcess;
    let done = false;
    const finish = (result: Effect.Effect<Ran, string>) => {
      if (done) return;
      done = true;
      resume(result);
    };
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (cause) {
      finish(Effect.fail(`could not run ${file}: ${String(cause)}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      stdout += data;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (data: string) => {
      stderr = (stderr + data).slice(-2_048);
    });
    child.once("error", (cause) =>
      finish(
        Effect.fail(
          (cause as NodeJS.ErrnoException).code === "ENOENT"
            ? `${file} is not installed`
            : `could not run ${file}: ${cause.message}`,
        ),
      ),
    );
    child.once("close", (code) =>
      finish(Effect.succeed({ code, stdout, stderr })),
    );
    return Effect.sync(() => {
      done = true;
      child.kill("SIGKILL");
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: COMMAND_TIMEOUT,
      orElse: () => Effect.fail(`${file} did not finish in time`),
    }),
  );

const nonce = (): string => randomBytes(3).toString("hex");

/** A file's text, or `undefined` when it cannot be read. */
const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The flags every scope is started with, the probe's included, so the probe proves them. */
const scopeFlags = (
  unit: string,
  description: string,
  properties: readonly string[],
): string[] => [
  "--user",
  "--scope",
  "--quiet",
  "--expand-environment=no",
  `--unit=${unit}`,
  `--description=${description}`,
  "-p",
  `TimeoutStopSec=${STOP_TIMEOUT}`,
  ...properties.flatMap((property) => ["-p", property]),
];

/**
 * Asks the user manager for one throwaway scope (`cat /proc/self/cgroup` in it) and reads
 * where it ran: the same flags every real scope uses, so a `systemd-run` too old for one of
 * them, a user manager that cannot be reached, or a cgroup v1 system all answer
 * `unavailable` here, once, instead of failing a session later. ~25 ms.
 */
export const probeUserScopes = (
  prefix: string,
): Effect.Effect<ScopeAvailability> =>
  Effect.gen(function* () {
    const unavailable = (reason: string): ScopeAvailability => ({
      _tag: "unavailable",
      reason,
    });
    if (process.platform !== "linux") {
      return unavailable("systemd user scopes exist only on Linux");
    }
    const unit = `${prefix}probe-${nonce()}.scope`;
    const ran = yield* Effect.result(
      run("systemd-run", [
        ...scopeFlags(unit, "bit: can agent sessions be contained", []),
        "--",
        "cat",
        "/proc/self/cgroup",
      ]),
    );
    if (ran._tag === "Failure") return unavailable(ran.failure);
    if (ran.success.code !== 0) {
      const said = ran.success.stderr.trim().split("\n").at(-1) ?? "";
      return unavailable(
        `systemd-run --user --scope failed: ${said === "" ? `exit ${String(ran.success.code)}` : said}`,
      );
    }
    const line = ran.success.stdout
      .split("\n")
      .find((each) => each.startsWith("0::"));
    if (line === undefined) {
      return unavailable(
        "the scope did not run on the unified (v2) cgroup hierarchy",
      );
    }
    const path = line.slice(3).trim();
    if (!path.endsWith(`/${unit}`)) {
      return unavailable(
        `a probe scope ran in ${path}, not in its own cgroup ${unit}`,
      );
    }
    const slice = dirname(path);
    const controllers = readText(
      join(CGROUP_ROOT, slice, "cgroup.controllers"),
    );
    if (controllers === undefined) {
      return unavailable(
        `the scopes' cgroup ${join(CGROUP_ROOT, slice)} cannot be read`,
      );
    }
    return {
      _tag: "available",
      scopes: {
        prefix,
        slice,
        memoryController: controllers.split(/\s+/).includes("memory"),
      },
    } satisfies ScopeAvailability;
  });

/** A fresh unit name for one process of `sessionId`. */
export const scopeUnitFor = (scopes: UserScopes, sessionId: string): string =>
  `${scopes.prefix}${sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}-${nonce()}.scope`;

/**
 * How long the scope's watcher gives what is left in it after `SIGTERM`, in seconds, before
 * `cgroup.kill` ({@link SCOPE_SCRIPT}).
 */
const WATCH_GRACE_SECONDS = 1;

/**
 * The shell every scope runs first: it starts one or two **watchers** in the scope and then
 * `exec`s the agent in its own place (follow-ups B, item 3; bug-forge B fix 2).
 *
 * ## Why
 *
 * A server that is `SIGKILL`ed runs no finalizer. Pi then exits on its stdin's EOF, but what
 * its agent left in the background (`nohup sleep &`) stayed in the scope until the next
 * boot's reaper — possibly never, if the server is not started again. The watcher ends the
 * scope when the agent ends, **for any reason**, with nobody else's help: it waits for the
 * agent's pid to go (`tail --pid`, a sleep loop where `tail` has no `--pid`), sends every
 * other process in the scope `SIGTERM`, gives them {@link WATCH_GRACE_SECONDS}, then kills
 * the whole cgroup (`cgroup.kill`; one by one before Linux 5.14). The emptied scope unloads.
 *
 * **The second watcher waits for the server** (`$1`, the pid {@link scopedCommand} is given
 * as `watchedPid`; `-` for none) and does the same when *it* goes. An agent that does not
 * exit on its stdin's EOF needs it: a Claude Code CLI whose server was `SIGKILL`ed in the
 * middle of a turn finished the tool it was running (up to its own 600 s limit) and then
 * went on with the turn — more model calls, more shell commands against the target, files
 * written into its attempt's folder — with nobody supervising it, for 10+ minutes (phase B
 * review 2, M1, measured on CC haiku and the z.ai instance). Watching the server ends that
 * scope about 1.5 s after the kill, whatever the agent does with its stdin. The server is
 * the agent's parent, so this is the parent-death signal Bun's `spawn` cannot ask for, and
 * it reaches every process in the scope rather than the agent alone. A `bun --watch`
 * restart keeps the server's pid, so it does not fire there; the startup reaper
 * ({@link reapUserScopes}) and the owned-process records cover that case.
 *
 * ## What it keeps
 *
 * The agent is `exec`ed by the shell `systemd-run` itself `exec`s, so it is still **the
 * process this server spawned**: the same pid (the owned-process record and its start-time
 * identity), the same stdin/stdout/stderr pipes, the same fd 3 (the credential), its own
 * process title, and its own exit code or signal. Each watcher is a fork of the shell from
 * before the `exec`, so it is the agent's child, in the scope from its first instruction;
 * it holds **none** of the agent's descriptors (`</dev/null >/dev/null 2>&1 3>&-`), so the
 * credential pipe, Pi's stdout and its stderr close when Pi's own copies do.
 *
 * The cgroup is read from `/proc/self/cgroup` before anything is forked, so the watcher
 * kills the scope it was started in and nothing else. Whichever watcher fires first ends
 * the other with the rest. **A watcher that has fired ignores `SIGTERM`** (`trap`, first
 * thing in `end`): a killed server and its agent go within the same half second, so both
 * watchers often fire together, and each one's `SIGTERM` reached the other. Now and then
 * both died of it before either had signalled the agent's jobs, which then ran on with
 * nothing left to end them (round slowtests: 1 kill in 30 under load). A watcher that has
 * not fired yet still dies of the other's `SIGTERM`, and the one that sent it is past its
 * `trap`, so one of them always reaches `cgroup.kill`. A server alive when the agent dies
 * still stops the scope itself (`stopOwnedChild` over {@link scopeHandle}), as before; the
 * two converge, and whichever comes second finds less to do. A watcher killed by hand
 * leaves the scope to the startup reaper ({@link reapUserScopes}), as before.
 *
 * `$` is literal here only because every scope is started with `--expand-environment=no`.
 */
export const SCOPE_SCRIPT = [
  'cg=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)',
  "main=$$",
  "watched=$1",
  "shift",
  "end() {",
  "  trap '' TERM",
  "  self=$(exec sh -c 'echo $PPID')",
  '  for pid in $(cat "$cg/cgroup.procs" 2>/dev/null); do',
  '    [ "$pid" = "$self" ] || kill -TERM "$pid" 2>/dev/null',
  "  done",
  `  sleep ${String(WATCH_GRACE_SECONDS)}`,
  '  echo 1 > "$cg/cgroup.kill" 2>/dev/null ||',
  '    kill -KILL $(cat "$cg/cgroup.procs" 2>/dev/null) 2>/dev/null',
  "}",
  "(",
  '  tail --pid="$main" -s 0.5 -f /dev/null 2>/dev/null ||',
  '    while kill -0 "$main" 2>/dev/null; do sleep 0.5; done',
  "  end",
  ") </dev/null >/dev/null 2>&1 3>&- &",
  'if [ "$watched" != - ]; then',
  "  (",
  '    tail --pid="$watched" -s 0.5 -f /dev/null 2>/dev/null ||',
  '      while kill -0 "$watched" 2>/dev/null; do sleep 0.5; done',
  "    end",
  "  ) </dev/null >/dev/null 2>&1 3>&- &",
  "fi",
  'exec "$@"',
].join("\n");

/** `$0` of the scope's shell: what `ps` shows for it until it `exec`s the agent. */
const SCOPE_SHELL_NAME = "bit-scope";

/**
 * The command that runs `file args…` in a new scope `unit`, under the watchers that end the
 * scope when `file` ends or when `watchedPid` (the server: `process.pid`) does
 * ({@link SCOPE_SCRIPT}). With `memoryMax` (systemd's syntax: `2G`),
 * the scope is capped there with no swap, and **stopped whole** when the kernel kills
 * anything in it for memory (`OOMPolicy=stop`): an agent whose shell was killed under it
 * would otherwise carry on, its tool failing for a reason nobody is told.
 */
export const scopedCommand = (
  unit: string,
  input: {
    readonly description: string;
    readonly memoryMax: string | undefined;
    /** The process whose exit also ends the scope; none when `undefined`. */
    readonly watchedPid: number | undefined;
    readonly file: string;
    readonly args: readonly string[];
  },
): { readonly file: string; readonly args: readonly string[] } => ({
  file: "systemd-run",
  args: [
    ...scopeFlags(
      unit,
      input.description,
      input.memoryMax === undefined
        ? []
        : [`MemoryMax=${input.memoryMax}`, "MemorySwapMax=0", "OOMPolicy=stop"],
    ),
    "--",
    "/bin/sh",
    "-c",
    SCOPE_SCRIPT,
    SCOPE_SHELL_NAME,
    input.watchedPid === undefined ? "-" : String(input.watchedPid),
    input.file,
    ...input.args,
  ],
});

/** Every pid in a cgroup and the cgroups under it. */
const membersOf = (directory: string): number[] => {
  const pids: number[] = [];
  const visit = (path: string) => {
    try {
      for (const line of readFileSync(join(path, "cgroup.procs"), "utf8").split(
        "\n",
      )) {
        const pid = Number(line);
        if (Number.isSafeInteger(pid) && pid > 1) pids.push(pid);
      }
    } catch {
      return; // Gone, or never made.
    }
    try {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory()) visit(join(path, entry.name));
      }
    } catch {
      // Gone between the two reads.
    }
  };
  visit(directory);
  return pids;
};

/** One `key value` line of a cgroup's flat-keyed file, as a number. */
const cgroupCount = (
  directory: string,
  file: string,
  key: string,
): number | undefined => {
  try {
    const match = new RegExp(`^${key} (\\d+)$`, "m").exec(
      readFileSync(join(directory, file), "utf8"),
    );
    return match === null ? undefined : Number(match[1]);
  } catch {
    return undefined;
  }
};

/**
 * One scope, seen through its cgroup: a {@link ProcessTree} for `stopOwnedChild`, and what
 * the process's death needs to be told apart from a crash.
 */
export interface ScopeHandle extends ProcessTree {
  readonly unit: string;
  /** The scope's cgroup directory. */
  readonly directory: string;
  /**
   * Whether the kernel killed anything in the scope for memory: the cgroup's own
   * `oom_kill` count while the cgroup lasts (or as last seen by a refresh), else the user
   * manager's verdict on the unit (`Result=oom-kill`).
   */
  readonly outOfMemory: Effect.Effect<boolean>;
  /**
   * The cgroup's own `oom_kill` count alone, read now: for an exit handler, which runs while
   * the scope's watchers still hold its cgroup open. `false` once it is gone.
   */
  readonly outOfMemoryNow: () => boolean;
  /**
   * Whether the scope holds a process its agent, running as `agentPid`, left behind: one
   * that no longer descends from it, as `nohup … &` leaves a command once the shell that
   * started it is over. The agent's MCP servers, the calls it is running and the scope's
   * watchers all descend from it, so none of them counts.
   */
  readonly leftBehind: (agentPid: number) => boolean;
  /** Clears a scope that ended `failed` from the user manager. Never fails. */
  readonly release: Effect.Effect<void>;
}

export const scopeHandle = (scopes: UserScopes, unit: string): ScopeHandle => {
  const directory = join(CGROUP_ROOT, scopes.slice, unit);
  /** The scope's cgroup (subtree included) still holds a process. */
  const populated = (): boolean => {
    try {
      return /^populated 1$/m.test(
        readFileSync(join(directory, "cgroup.events"), "utf8"),
      );
    } catch {
      return false; // No cgroup: never made, or emptied and removed.
    }
  };
  const signal = (sig: NodeJS.Signals) => {
    if (sig === "SIGKILL") {
      try {
        // The whole subtree, atomically: nothing forks its way past it.
        writeFileSync(join(directory, "cgroup.kill"), "1");
        return;
      } catch {
        // A kernel before 5.14, or the cgroup is gone: one by one below.
      }
    }
    for (const pid of membersOf(directory)) {
      if (pid === process.pid) continue;
      try {
        process.kill(pid, sig);
      } catch {
        // Exited between the read and the signal.
      }
    }
  };
  let sawOom = false;
  const noteOom = () => {
    if ((cgroupCount(directory, "memory.events", "oom_kill") ?? 0) > 0)
      sawOom = true;
    return sawOom;
  };
  const look = (): TreeLook => ({ alive: populated(), signal });
  return {
    unit,
    directory,
    refresh: () => {
      noteOom();
    },
    look,
    alive: populated,
    signal,
    outOfMemoryNow: noteOom,
    leftBehind: (agentPid) => {
      const members = new Set(membersOf(directory));
      // Its first ancestor outside the scope is the user manager, which took it over. A
      // process gone since the read has no parent to ask for, and nothing left to lose.
      return [...members].some((pid) => {
        if (pid === agentPid) return false;
        const parent = parentOf(pid);
        return parent !== undefined && !members.has(parent);
      });
    },
    // A scope holds everything already; there is no group to adopt.
    adoptOrphanedGroup: () => undefined,
    outOfMemory: Effect.suspend(() =>
      noteOom()
        ? Effect.succeed(true)
        : run("systemctl", [
            "--user",
            "show",
            "--property=Result",
            "--value",
            unit,
          ]).pipe(
            Effect.map((ran) => ran.stdout.trim() === "oom-kill"),
            Effect.orElseSucceed(() => false),
          ),
    ),
    release: Effect.ignore(run("systemctl", ["--user", "reset-failed", unit])),
  };
};

/** What the startup reaper did with one leftover scope. */
export interface ScopeReapOutcome {
  readonly unit: string;
  readonly state: "stopped" | "cleared" | "survived";
  readonly detail: string;
}

export const renderScopeReapOutcome = (outcome: ScopeReapOutcome): string =>
  `${outcome.unit}: ${outcome.state} — ${outcome.detail}`;

/** The processes in a cgroup, named, for the reaper's line: `sleep (4211), bash (4210)`. */
const describeMembers = (directory: string): string => {
  const named = membersOf(directory).map((pid) => {
    let comm = "?";
    try {
      comm = readFileSync(`/proc/${String(pid)}/comm`, "utf8").trim();
    } catch {
      // Exited meanwhile.
    }
    return `${comm} (${String(pid)})`;
  });
  return named.length === 0 ? "no process" : named.join(", ");
};

/** `key=value` lines of `systemctl show`. */
const properties = (text: string): ReadonlyMap<string, string> =>
  new Map(
    text.split("\n").flatMap((line) => {
      const at = line.indexOf("=");
      return at <= 0 ? [] : [[line.slice(0, at), line.slice(at + 1)] as const];
    }),
  );

/**
 * Stops every scope whose name starts with `prefix` — at startup, all of them were left by
 * an earlier run of this installation (a `SIGKILL`ed server, a `bun --watch` restart). After
 * a `SIGKILL` the scope's watchers ({@link SCOPE_SCRIPT}) normally ended it within a second
 * or two; what is left here is a scope whose watchers were killed too (by the agent, or with
 * the whole user session), one a `bun --watch` restart left (the server kept its pid, so the
 * watcher on it never fired), or one whose processes outlived the watcher's `SIGKILL`.
 * Failed scopes (an OOM kill nobody cleared) are cleared.
 *
 * **Before anything of this run's is spawned**, as for the owned-process records: a scope
 * of this run's own would be indistinguishable from a leftover.
 *
 * Only ever the units `systemctl --user list-units '<prefix>*'` lists *and* whose names
 * start with `prefix`, which holds this server's id: never another server's. Cannot fail:
 * no user manager means nothing to reap.
 */
export const reapUserScopes = (
  prefix: string,
): Effect.Effect<readonly ScopeReapOutcome[]> =>
  Effect.gen(function* () {
    if (process.platform !== "linux") return [];
    const listed = yield* Effect.result(
      run("systemctl", [
        "--user",
        "list-units",
        "--all",
        "--plain",
        "--no-legend",
        "--full",
        `${prefix}*`,
      ]),
    );
    if (listed._tag === "Failure" || listed.success.code !== 0) return [];
    const units = listed.success.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter((unit) => unit.startsWith(prefix) && unit.endsWith(".scope"));
    // Every unit at once (phase B review 3, L3): each stop can take the scope's 3 s
    // TimeoutStopSec, and the agents in the ones not yet reached run on meanwhile.
    const reapOne = (unit: string): Effect.Effect<ScopeReapOutcome> =>
      Effect.gen(function* () {
        const shown = yield* Effect.result(
          run("systemctl", [
            "--user",
            "show",
            "--property=ActiveState,ControlGroup,Result",
            unit,
          ]),
        );
        const props =
          shown._tag === "Success"
            ? properties(shown.success.stdout)
            : new Map<string, string>();
        const state = props.get("ActiveState") ?? "unknown";
        const group = props.get("ControlGroup") ?? "";
        if (state === "failed" || state === "inactive") {
          yield* Effect.ignore(
            run("systemctl", ["--user", "reset-failed", unit]),
          );
          return {
            unit,
            state: "cleared",
            detail: `it had already ended (${props.get("Result") ?? state}); its record was cleared`,
          } satisfies ScopeReapOutcome;
        }
        const held =
          group === ""
            ? "its processes"
            : describeMembers(join(CGROUP_ROOT, group));
        const stopped = yield* Effect.result(
          run("systemctl", ["--user", "stop", unit]),
        );
        yield* Effect.ignore(
          run("systemctl", ["--user", "reset-failed", unit]),
        );
        const after = yield* Effect.result(
          run("systemctl", [
            "--user",
            "show",
            "--property=ActiveState",
            "--value",
            unit,
          ]),
        );
        const still =
          after._tag === "Success" &&
          ["active", "activating", "deactivating"].includes(
            after.success.stdout.trim(),
          );
        return (
          stopped._tag === "Success" && stopped.success.code === 0 && !still
            ? { unit, state: "stopped", detail: `stopped ${held}` }
            : {
                unit,
                state: "survived",
                detail: `could not stop ${held}: ${
                  stopped._tag === "Failure"
                    ? stopped.failure
                    : stopped.success.stderr.trim() ||
                      `exit ${String(stopped.success.code)}`
                }`,
              }
        ) satisfies ScopeReapOutcome;
      });
    return yield* Effect.forEach(units, reapOne, { concurrency: "unbounded" });
  });
