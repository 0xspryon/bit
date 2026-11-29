/**
 * The server's containment wiring (phase B review 3, L2) and its boot reap (L3), against the
 * real user manager.
 *
 * - Each driver gets the record directory and the probe's scopes under **its own** prefix,
 *   and the instance's `memoryMax`: undoing any of it in `main.ts` would let a CLI outlive
 *   a killed server again, with no test noticing.
 * - The boot reap stops leftover scopes of **both** prefixes, and does it all at once: a
 *   `bun --watch` restart left several busy CLIs that each took the 3 s grace in turn.
 *
 * The "leftovers" are shells that ignore SIGTERM, in scopes named under a prefix unique to
 * this run, each also recorded as an owned process, which is what a killed server leaves.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import {
  agentScopePrefixes,
  claudeCodeContainment,
  piContainment,
  reapLeftovers,
} from "./agentContainment";
import { processIdentity, recordOwnedProcess } from "./ownedProcesses";
import {
  claudeCodeScopePrefix,
  piScopePrefix,
  scopedCommand,
  type ScopeAvailability,
} from "./userScopes";

const hasUserManager =
  spawnSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" })
    .error === undefined;
const skipScopes = !hasUserManager || process.env.BIT_SKIP_SCOPE_TESTS === "1";

/** This run's own installation id, so nothing here touches another's scope. */
const SERVER = `acwt${randomBytes(4).toString("hex")}`;

const systemctl = (...args: string[]) =>
  spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

const listed = (prefix: string): string[] =>
  (
    systemctl(
      "list-units",
      "--all",
      "--plain",
      "--no-legend",
      "--full",
      `${prefix}*`,
    ).stdout ?? ""
  )
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((unit) => unit.startsWith(prefix));

const sweep = () => {
  for (const { prefix } of agentScopePrefixes(SERVER)) {
    const units = listed(prefix);
    if (units.length === 0) continue;
    systemctl("stop", ...units);
    systemctl("reset-failed", ...units);
  }
};

const root = mkdtempSync(join(tmpdir(), "bit-agent-containment-"));

afterEach(sweep);
afterAll(() => {
  sweep();
  rmSync(root, { recursive: true, force: true });
});

const AVAILABLE: ScopeAvailability = {
  _tag: "available",
  scopes: { prefix: "bit-pi-probe-", slice: "user.slice" } as never,
};

describe("each driver's containment", () => {
  test("Claude Code gets the record folder, bit-cc- scopes and its memory cap", () => {
    const wired = claudeCodeContainment({
      serverId: "abc123",
      availability: AVAILABLE,
      recordDirectory: "/records",
      memoryMax: "2G",
    });
    expect(wired.recordDirectory).toBe("/records");
    expect(wired.memoryMax).toBe("2G");
    expect(
      wired.containment._tag === "available"
        ? wired.containment.scopes.prefix
        : "none",
    ).toBe(claudeCodeScopePrefix("abc123"));
  });

  test("Pi gets the same record folder and bit-pi- scopes; no cap when none is set", () => {
    const wired = piContainment({
      serverId: "abc123",
      availability: AVAILABLE,
      recordDirectory: "/records",
      memoryMax: undefined,
    });
    expect(wired.recordDirectory).toBe("/records");
    expect("memoryMax" in wired).toBe(false);
    expect(
      wired.containment._tag === "available"
        ? wired.containment.scopes.prefix
        : "none",
    ).toBe(piScopePrefix("abc123"));
  });

  test("no user manager stays no user manager, for either driver", () => {
    const none: ScopeAvailability = { _tag: "unavailable", reason: "no bus" };
    for (const wire of [claudeCodeContainment, piContainment]) {
      expect(
        wire({
          serverId: "abc123",
          availability: none,
          recordDirectory: "/records",
          memoryMax: undefined,
        }).containment,
      ).toEqual(none);
    }
  });

  test("the boot reap looks under both drivers' prefixes", () => {
    expect(agentScopePrefixes("abc123").map((each) => each.prefix)).toEqual([
      piScopePrefix("abc123"),
      claudeCodeScopePrefix("abc123"),
    ]);
  });
});

/** A leftover: a shell that ignores SIGTERM in a scope named `unit`, recorded. */
const leftover = async (unit: string, records: string): Promise<number> => {
  const launched = scopedCommand(unit, {
    description: "bit containment wiring test",
    memoryMax: undefined,
    watchedPid: undefined,
    file: "sh",
    args: [
      "-c",
      `trap '' TERM; while kill -0 ${String(process.pid)} 2>/dev/null; do sleep 0.2; done`,
    ],
  });
  const child = spawn(launched.file, [...launched.args], {
    stdio: "ignore",
    detached: true,
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new Error("no leftover started");
  const deadline = Date.now() + 5_000;
  while (!listed(unit).includes(unit)) {
    if (Date.now() > deadline) throw new Error(`${unit} never started`);
    await Bun.sleep(20);
  }
  recordOwnedProcess(records, { pid, command: `leftover in ${unit}` });
  return pid;
};

describe.skipIf(skipScopes)("the boot reap", () => {
  test("stops leftovers of both drivers at once, scopes before records, and leaves no record", async () => {
    const records = join(root, "records");
    const pids = await Promise.all([
      leftover(`${claudeCodeScopePrefix(SERVER)}one.scope`, records),
      leftover(`${claudeCodeScopePrefix(SERVER)}two.scope`, records),
      leftover(`${piScopePrefix(SERVER)}three.scope`, records),
    ]);
    expect(pids.every((pid) => processIdentity(pid) !== undefined)).toBe(true);

    const started = Date.now();
    const reaped = await Effect.runPromise(
      reapLeftovers({ serverId: SERVER, recordDirectory: records }),
    );
    const took = Date.now() - started;

    expect(
      reaped.scopes.map(({ name, outcomes }) => [
        name,
        outcomes.map((outcome) => outcome.state),
      ]),
    ).toEqual([
      ["pi", ["stopped"]],
      ["claude code", ["stopped", "stopped"]],
    ]);
    // The scopes went first, so every record names a process that is already gone.
    expect(reaped.records.map((outcome) => outcome.state)).toEqual([
      "stale",
      "stale",
      "stale",
    ]);
    expect(pids.some((pid) => processIdentity(pid) !== undefined)).toBe(false);
    expect(readdirSync(records)).toEqual([]);
    // Each scope's stop takes its 3 s TimeoutStopSec against a TERM-ignoring shell; one
    // after another that is 9 s and more, at once about 3.
    expect(took).toBeLessThan(5_000);
  }, 30_000);
});
