/**
 * Claude Code CLIs contained like Pi's (bug-forge B fix 2; phase B review 2, M1): each in a
 * systemd user scope whose watcher ends it when the **server** dies, and each recorded for
 * the next boot's reaper.
 *
 * The finding: a CLI in the middle of a turn does not exit on its stdin's EOF, so after a
 * lone `SIGKILL` of the server it ran its tool to the end and went on with its turn,
 * unsupervised, for 10+ minutes. A test cannot kill its own process, so the "server" here
 * is a stand-in process whose pid the harness is told to watch (`serverPid`); everything
 * else is the harness's own spawner, driven by a scripted SDK exactly as the real SDK drives
 * it, through `options.spawnClaudeCodeProcess`. The "CLI" is a shell that ignores its
 * stdin's EOF and runs a tool with `setsid`, in a session of its own, as CLI 2.1.310 runs
 * every Bash tool.
 *
 * Every scope is named with a prefix unique to this run, and every one still listed under
 * it is stopped after each test, pass or fail. A user manager that cannot be reached skips
 * the scope tests only when `BIT_SKIP_SCOPE_TESTS=1` says the skip is meant.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { AgentHarness, type SessionRef } from "./agentHarness";
import {
  claudeCodeHarness,
  type ClaudeCodeHarnessOptions,
  type ClaudeCodeSdk,
  type HarnessQuery,
} from "./claudeCodeClient";
import { processIdentity, reapOwnedProcesses } from "./ownedProcesses";
import {
  claudeCodeScopePrefix,
  probeUserScopes,
  type ScopeAvailability,
} from "./userScopes";

const hasUserManager =
  spawnSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" })
    .error === undefined;
const skipScopes = !hasUserManager || process.env.BIT_SKIP_SCOPE_TESTS === "1";

/** This run's own prefix: `bit-cc-ccct<hex>-`, so nothing here touches another's scope. */
const PREFIX = claudeCodeScopePrefix(`ccct${randomBytes(3).toString("hex")}`);

const systemctl = (...args: string[]) =>
  spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

/** The units listed under a prefix. */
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
  const units = listed(PREFIX);
  if (units.length === 0) return;
  systemctl("stop", ...units);
  systemctl("reset-failed", ...units);
};

let root: string;
let containment: ScopeAvailability;
/** Stand-in servers still running, killed after each test. */
const servers: ChildProcess[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "bit-cc-scope-"));
  containment = skipScopes
    ? { _tag: "unavailable", reason: "skipped" }
    : await Effect.runPromise(probeUserScopes(PREFIX));
});

afterEach(() => {
  for (const server of servers.splice(0)) server.kill("SIGKILL");
  sweep();
});

afterAll(() => {
  sweep();
  rmSync(root, { recursive: true, force: true });
});

/**
 * A tool that runs **for as long as this test process lives** and no longer, so a run
 * killed from outside leaves nothing behind for more than a moment.
 */
const TOOL = `sh -c 'while kill -0 ${String(process.pid)} 2>/dev/null; do sleep 0.2; done'`;

/**
 * The "CLI": starts its tool in a session of its own, writes both pids, and then ignores
 * its stdin's EOF — what CLI 2.1.310 does in the middle of a turn — for as long as this
 * test process lives.
 */
const CLI = (pidFile: string, extra = "") =>
  `${extra}setsid ${TOOL} & echo "$$ $!" > '${pidFile}'; while kill -0 ${String(process.pid)} 2>/dev/null; do sleep 0.2; done`;

/** An SDK whose query spawns `script` and then reads nothing until it is closed. */
const spawningSdk = (script: string): ClaudeCodeSdk => ({
  query: ({ prompt, options }) => {
    const spawnCli = options.spawnClaudeCodeProcess;
    if (spawnCli === undefined)
      throw new Error("the harness spawned nothing itself");
    const child = spawnCli({
      command: "sh",
      args: ["-c", script],
      env: { ...process.env },
      signal: new AbortController().signal,
    });
    void (async () => {
      for await (const _message of prompt) void _message;
    })();
    let wake: (() => void) | undefined;
    let closed = false;
    const query: HarnessQuery = {
      setMcpServers: async () => ({}),
      interrupt: async () => undefined,
      stopTask: async () => undefined,
      getContextUsage: async () => ({}),
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      close: () => {
        closed = true;
        child.stdin.end();
        wake?.();
      },
      [Symbol.asyncIterator]: async function* () {
        while (!closed) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        yield* [] as SDKMessage[];
      },
    };
    return query;
  },
  sessionMessages: () => Promise.resolve([]),
  sessionInfo: () => Promise.resolve(undefined),
  subagentMessages: () => Promise.resolve([]),
  listSubagents: () => Promise.resolve([]),
});

const SESSION = "77777777-0000-4000-8000-0000000000cc";

interface Running {
  readonly harness: AgentHarness["Service"];
  readonly scope: Scope.Closeable;
  readonly records: string;
  readonly ref: SessionRef;
  readonly cli: number;
  readonly tool: number;
}

let counter = 0;

/** A harness with one session whose "CLI" is running its tool. */
const running = async (
  overrides: Partial<ClaudeCodeHarnessOptions>,
  extra = "",
): Promise<Running> => {
  counter += 1;
  const base = join(root, `f${String(counter)}`);
  const records = join(base, "records");
  const pidFile = join(base, "pids");
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      claudeCodeHarness({
        sdk: spawningSdk(CLI(pidFile, extra)),
        controlTimeout: "2 seconds",
        cliStopBounds: { terminateGrace: 300, killGrace: 500, poll: 10 },
        recordDirectory: records,
        ...overrides,
      }),
      scope,
    ),
  );
  const harness = Context.get(context, AgentHarness);
  mkdirSync(base, { recursive: true });
  const ref = await Effect.runPromise(
    Effect.tap(
      harness.createSession({
        title: "containment",
        model: "claude-sonnet-5",
        directory: base,
        sessionId: SESSION,
        multiTurn: true,
      }),
      () => harness.prompt(SESSION, "go"),
    ),
  );
  const pids = await until(() => {
    try {
      const [cli, tool] = readFileSync(pidFile, "utf8")
        .trim()
        .split(" ")
        .map(Number);
      return cli !== undefined && tool !== undefined && tool > 0
        ? { cli, tool }
        : undefined;
    } catch {
      return undefined;
    }
  }, "the stand-in CLI to start its tool");
  return { harness, scope, records, ref, ...pids };
};

/** Whether something would end with the CLI that no turn or task of its own says. */
const outstanding = async (each: Running): Promise<boolean> =>
  (await Effect.runPromise(each.harness.sessionStatus(SESSION))).outstanding ===
  true;

const close = (each: Running) =>
  Effect.runPromise(Scope.close(each.scope, Exit.void));

const until = async <A>(
  check: () => A | undefined | false,
  what: string,
  ms = 10_000,
): Promise<A> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

const alive = (pid: number) => processIdentity(pid) !== undefined;

const recordsIn = (directory: string): string[] => {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
};

/**
 * A stand-in server: a process of its own whose death the scope's watcher waits for.
 *
 * `sleep` itself, never `sh -c "sleep 600"` (F2 review 2, N4): a shell that forks the sleep
 * is what the SIGKILL reaches, and the sleep it left behind kept the test run's own scope
 * unit alive for ten minutes after the run had exited.
 */
const standInServer = (): number => {
  const server = spawn("sleep", ["600"], {
    stdio: "ignore",
    detached: true,
  });
  servers.push(server);
  if (server.pid === undefined) throw new Error("no stand-in server");
  return server.pid;
};

test.skipIf(skipScopes)("the user manager can give this run a scope", () => {
  expect(containment).toMatchObject({ _tag: "available" });
});

describe.skipIf(skipScopes)("a Claude Code CLI in a scope of its own", () => {
  test("a lone SIGKILL of the server ends a CLI that ignores its stdin's EOF and SIGTERM, and the tool it started in a session of its own, within seconds", async () => {
    const server = standInServer();
    // A real CLI outlives SIGTERM for about a second (phase B review 3, L1): only the
    // watcher's `cgroup.kill` after its grace ends this one, and its tool (which inherits
    // the ignored TERM).
    const each = await running(
      { containment, serverPid: server },
      "trap '' TERM; ",
    );
    try {
      const unit = listed(PREFIX)[0];
      expect(unit).toBeDefined();
      // The scope holds the CLI and its tool: membership is the kernel's fact.
      const procs = readFileSync(
        `/sys/fs/cgroup${(readFileSync(`/proc/${String(each.tool)}/cgroup`, "utf8").match(/^0::(.*)$/m) ?? [])[1] ?? ""}/cgroup.procs`,
        "utf8",
      );
      expect(procs.split("\n")).toContain(String(each.cli));
      expect(alive(each.cli) && alive(each.tool)).toBe(true);

      process.kill(server, "SIGKILL");
      const started = Date.now();
      await until(
        () => !alive(each.cli) && !alive(each.tool),
        "the CLI and its tool to go with the server",
      );
      // The watcher polls every 0.5 s and gives SIGTERM 1 s: ~1.5 s, and never the 10 min.
      expect(Date.now() - started).toBeLessThan(4_000);
      await until(() => listed(PREFIX).length === 0, "the scope to unload");
    } finally {
      await close(each);
    }
  }, 20_000);

  test("while it runs the CLI is recorded by session, never by its argv; End stops it, tool and scope, and drops the record", async () => {
    const each = await running({ containment });
    try {
      const names = recordsIn(each.records);
      expect(names).toEqual([`${String(each.cli)}.json`]);
      const text = readFileSync(join(each.records, names[0] ?? ""), "utf8");
      expect(text).toContain(`session ${SESSION}`);
      expect(text).toContain(PREFIX);
      // The argv carries the MCP configuration, a bearer among it, in the real CLI.
      expect(text).not.toContain("setsid");
      // A tool the CLI is still the parent of is not one it left behind, nor are the
      // scope's watchers.
      expect(await outstanding(each)).toBe(false);

      const started = Date.now();
      await Effect.runPromise(each.harness.endSession(each.ref));
      expect(alive(each.cli)).toBe(false);
      expect(alive(each.tool)).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(recordsIn(each.records)).toEqual([]);
      await until(() => listed(PREFIX).length === 0, "the scope to unload");
    } finally {
      await close(each);
    }
  }, 20_000);

  test("End stops a daemon the CLI double-forked out of its process tree: the scope, not the tracker, is what is stopped", async () => {
    // `sh -c 'setsid sh daemon &' &`: the middle shell exits at once, so the daemon is
    // reparented away from the CLI before any tree refresh can see it (L1, mutant C07).
    const daemonPid = join(root, `daemon-${String(counter + 1)}.pid`);
    const daemon = join(root, `daemon-${String(counter + 1)}.sh`);
    writeFileSync(
      daemon,
      `echo $$ > '${daemonPid}'; while kill -0 ${String(process.pid)} 2>/dev/null; do sleep 0.2; done\n`,
    );
    const each = await running(
      { containment, cliTreeRefresh: 60_000 },
      `sh -c 'setsid sh ${daemon} >/dev/null 2>&1 &' & `,
    );
    try {
      const pid = await until(() => {
        try {
          const read = Number(readFileSync(daemonPid, "utf8").trim());
          return read > 0 ? read : undefined;
        } catch {
          return undefined;
        }
      }, "the daemon to start");
      expect(alive(pid)).toBe(true);
      // The CLI knows nothing of it, and the idle close must (idlechats review 1, F2).
      expect(await outstanding(each)).toBe(true);
      await Effect.runPromise(each.harness.endSession(each.ref));
      await until(() => !alive(pid), "the daemon to go with the scope", 3_000);
      expect(alive(each.cli) || alive(each.tool)).toBe(false);
    } finally {
      await close(each);
    }
  }, 20_000);

  test("an instance's memoryMax caps the CLI's scope; none leaves it uncapped", async () => {
    const capped = await running({ containment, memoryMax: "512M" });
    try {
      const unit = listed(PREFIX)[0] ?? "";
      expect(
        systemctl("show", "-p", "MemoryMax", "--value", unit).stdout?.trim(),
      ).toBe(String(512 * 1024 * 1024));
      expect(
        systemctl("show", "-p", "OOMPolicy", "--value", unit).stdout?.trim(),
      ).toBe("stop");
    } finally {
      await close(capped);
    }
    await until(() => listed(PREFIX).length === 0, "the scope to unload");
    const uncapped = await running({ containment });
    try {
      const unit = listed(PREFIX)[0] ?? "";
      expect(
        systemctl("show", "-p", "MemoryMax", "--value", unit).stdout?.trim(),
      ).toBe("infinity");
    } finally {
      await close(uncapped);
    }
  }, 30_000);

  test("forceEnd kills a scoped CLI that ignores SIGTERM, tool and all, at once", async () => {
    const each = await running({ containment }, "trap '' TERM; ");
    try {
      const started = Date.now();
      const forced = await Effect.runPromise(
        each.harness.forceEnd?.(each.ref) ?? Effect.succeed("absent"),
      );
      expect(forced).toBe("gone");
      expect(Date.now() - started).toBeLessThan(250);
      expect(alive(each.cli) || alive(each.tool)).toBe(false);
      expect(recordsIn(each.records)).toEqual([]);
    } finally {
      await close(each);
    }
  }, 20_000);

  test("closing the harness (a server's SIGTERM) ends every scoped CLI and leaves no record", async () => {
    const each = await running({ containment });
    await close(each);
    expect(alive(each.cli) || alive(each.tool)).toBe(false);
    expect(recordsIn(each.records)).toEqual([]);
    await until(() => listed(PREFIX).length === 0, "the scope to unload");
  }, 20_000);
});

/** The process group `pid` is in, from `/proc/<pid>/stat`; `undefined` once it is gone. */
const groupOf = (pid: number): number | undefined => {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    // After the command's closing parenthesis: state, ppid, pgrp.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[2]);
  } catch {
    return undefined;
  }
};

describe("a Claude Code CLI without a scope", () => {
  test("leads a process group of its own, so a tool in its group ends with it when it dies on its own (fup, O-L1)", async () => {
    const groupFile = join(root, `group-${String(counter + 1)}`);
    const each = await running({}, `${TOOL} & echo $! > '${groupFile}'; `);
    const groupTool = await until(() => {
      try {
        const pid = Number(readFileSync(groupFile, "utf8").trim());
        return pid > 0 ? pid : undefined;
      } catch {
        return undefined;
      }
    }, "the tool in the CLI's group");
    try {
      // `detached: true`: the kernel made the CLI a group leader, and its tool is in it.
      expect(groupOf(each.cli)).toBe(each.cli);
      expect(groupOf(groupTool)).toBe(each.cli);
      // The CLI dies on its own; what it started in its group must not outlive it.
      process.kill(each.cli, "SIGKILL");
      await until(
        () => !alive(groupTool),
        "the CLI's group to be stopped",
        5_000,
      );
      expect(alive(groupTool)).toBe(false);
    } finally {
      for (const pid of [groupTool, each.tool]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
      await close(each);
    }
  }, 20_000);

  test("is recorded, so the next boot's reaper ends a CLI a killed server left, and its group", async () => {
    // The tool here shares the CLI's group: without a scope, a tool in a session of its
    // own is beyond the record's reach (the documented limit; the scope is the fix).
    const each = await running(
      {},
      `sh -c 'while kill -0 ${String(process.pid)} 2>/dev/null; do sleep 0.2; done' & echo "$$ $!" > /dev/null; `,
    );
    try {
      expect(existsSync(join(each.records, `${String(each.cli)}.json`))).toBe(
        true,
      );
      // What the next boot does, before it spawns anything of its own.
      const outcomes = await Effect.runPromise(
        reapOwnedProcesses(each.records, {
          terminateGrace: 500,
          killGrace: 500,
          poll: 10,
        }),
      );
      expect(outcomes.map((outcome) => [outcome.pid, outcome.state])).toEqual([
        [each.cli, "terminated"],
      ]);
      expect(alive(each.cli)).toBe(false);
      expect(recordsIn(each.records)).toEqual([]);
    } finally {
      await close(each);
    }
  }, 20_000);
});
