/**
 * The Claude Code CLI's own process registry, as far as a model-list probe of bit's leaves
 * it behind (fuq review 1, Q1-L5; fur, item 5).
 *
 * ## What the files are
 *
 * Every CLI the SDK starts writes two files into its config folder's `sessions/` when it
 * starts, and removes them when it exits on its own (measured, CLI 2.1.351, four probes on a
 * fresh folder: `sessions/<pid>.json` holding `pid`, `startedAt` in epoch milliseconds and
 * `entrypoint: "sdk-ts"`, and `sessions/<pid>.<64 hex>.key`; both gone 1.06–1.26 s after
 * `close()`, exit code 0). A CLI that is signalled before it has done so — bit's probe was
 * sent `SIGTERM` the moment it answered and `SIGKILL` a second later — leaves both behind,
 * naming a pid that is dead: about 3 probes in 20 in the fuq review.
 *
 * ## Why only these files
 *
 * The folder is an instance's, and for the stock instance it is the operator's own
 * `~/.claude`, where every CLI the operator runs registers too. So this removes only what one
 * probe of bit's wrote, and only once that probe is gone: files named by the probe's pid,
 * that pid no longer running, and — for the `.json`, which says so — a file whose own `pid`
 * is that pid and whose `startedAt` is not before the probe was started. A file of any
 * other pid is never looked at. A pid that is running again (reused) is never touched: its
 * files may be a new process's.
 */
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Whether `pid` names a running process (one of another user's included). */
export const pidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM: it runs, as someone else. ESRCH: it does not.
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** How far a file's own times may sit before the probe's start: clock steps, file systems. */
const START_SLACK_MS = 2_000;

/**
 * Removes the registry files one probe left in `configDir/sessions`: `<pid>.json` and
 * `<pid>.<anything>.key`, where `pid` is the probe's and is no longer running. Returns the
 * names it removed. Never throws: a file it cannot read, or that is not the probe's, stays.
 */
export const removeProbeRegistry = (input: {
  readonly configDir: string;
  /** The probe CLI's pid. */
  readonly pid: number;
  /** When bit started the probe, in epoch milliseconds. */
  readonly startedAt: number;
  /** Whether a pid runs; {@link pidRunning}, which a test replaces. */
  readonly running?: ((pid: number) => boolean) | undefined;
}): readonly string[] => {
  const running = input.running ?? pidRunning;
  if (!Number.isInteger(input.pid) || input.pid <= 0) return [];
  if (running(input.pid)) return [];
  const folder = join(input.configDir, "sessions");
  let names: readonly string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const own = String(input.pid);
  const since = input.startedAt - START_SLACK_MS;
  const removed: string[] = [];
  const remove = (name: string) => {
    try {
      unlinkSync(join(folder, name));
      removed.push(name);
    } catch {
      // Gone already, or not ours to remove: left as it is.
    }
  };
  for (const name of names) {
    if (name === `${own}.json`) {
      let said: { pid?: unknown; startedAt?: unknown };
      try {
        said = JSON.parse(readFileSync(join(folder, name), "utf8")) as {
          pid?: unknown;
          startedAt?: unknown;
        };
      } catch {
        continue;
      }
      if (said.pid !== input.pid) continue;
      if (typeof said.startedAt !== "number" || said.startedAt < since)
        continue;
      remove(name);
    } else if (name.startsWith(`${own}.`) && name.endsWith(".key")) {
      // The key file says nothing of itself: its time is what ties it to this probe.
      let modified: number;
      try {
        modified = statSync(join(folder, name)).mtimeMs;
      } catch {
        continue;
      }
      if (modified < since) continue;
      remove(name);
    }
  }
  return removed;
};
