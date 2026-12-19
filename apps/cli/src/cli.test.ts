/**
 * The CLI's pure parts (release plan Task 7): `bit.env`, the service environment, the unit
 * and its `systemd-run` call, the port check and the activity count. Nothing here starts a
 * service, and nothing reads or writes `~/.bit`: every folder is a temp one.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { ENV_NAMES, renderEnvExample } from "@bit/env";
import {
  FleetStore,
  PASSWORD_SETTING_KEY,
  fleetRootsAt,
} from "@bit/server/fleet";
import { Effect } from "effect";

import { runningActivity } from "./activity";
import {
  DECLINED_STATUS,
  Refusal,
  backup,
  backupFrom,
  installation,
  main,
  parseArguments,
  resolveConfigDir,
  restore,
  serve,
  start,
  status,
} from "./bit";
import { bitEnvTemplate, parseBitEnv } from "./bitEnv";
import {
  CLAUDE_CODE_LOGIN_NAMES,
  composeServiceEnvironment,
} from "./environment";
import {
  journalArguments,
  lastExitStatus,
  type Host,
  type UnitStatus,
} from "./host";
import {
  PASSWORD_HANDOFF_FILE,
  handOffPassword,
  readHandedOffPassword,
} from "./passwordHandoff";
import {
  listeningLines,
  networkLines,
  networkUrls,
  PLAIN_HTTP_WARNING,
} from "./network";
import { missingAddress, type Listening } from "@bit/server/listening";
import { boundAddresses, checkBind, portInUse } from "./port";
import { systemdRunArguments, timeoutStopSeconds, unitName } from "./unit";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-cli-"));
  directories.push(directory);
  return directory;
};

describe("bit.env", () => {
  test("comments, blanks, quotes and = in a value", () => {
    const parsed = parseBitEnv(
      [
        "# a comment",
        "",
        "   # an indented comment",
        "PORT=9393",
        'HARNESS_INSTANCES="/srv/bit/instances.json"',
        "BIT_PASSWORD='with spaces and = signs'",
        "  WORKSPACE_ROOT = /data/work  ",
        "EMPTY=",
        "PORT=9394",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      values: {
        PORT: "9394",
        HARNESS_INSTANCES: "/srv/bit/instances.json",
        BIT_PASSWORD: "with spaces and = signs",
        WORKSPACE_ROOT: "/data/work",
        EMPTY: "",
      },
    });
  });

  test("a line that is not NAME=VALUE is refused with its line number", () => {
    const parsed = parseBitEnv(
      ["# settings", "PORT=9393", "FOO", "X=1"].join("\n"),
    );
    expect(parsed).toEqual({
      error: "bit.env line 3 is not NAME=VALUE: FOO",
    });
    expect(parseBitEnv("1PORT=3")).toHaveProperty("error");
    expect(parseBitEnv("export PORT=3")).toHaveProperty("error");
    expect(parseBitEnv('PORT="3')).toEqual({
      error: 'bit.env line 1 opens a quote it does not close: PORT="3',
    });
  });

  test("the template is every catalogue variable, commented out, and reads as empty", () => {
    const template = bitEnvTemplate();
    expect(template).toContain(renderEnvExample());
    for (const name of ENV_NAMES) expect(template).toContain(`\n# ${name}=\n`);
    expect(parseBitEnv(template)).toEqual({ values: {} });
  });
});

describe("the service environment", () => {
  const shell = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/operator",
    ANTHROPIC_BASE_URL: "https://api.example.invalid",
    PORT: "1",
    HUNT_ROOT: "/elsewhere",
    BIT_CONFIG_DIR: "/shell/config",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_SSE_PORT: "4444",
    BIT_PASSWORD: "typed-in-the-shell",
    "BASH_FUNC_x%%": "() { :; }",
    UNSET: undefined,
  };

  test("catalogue names come from bit.env only; the rest from the shell; CC session variables never", () => {
    const composed = composeServiceEnvironment({
      shell,
      bitEnv: { PORT: "9393" },
      configDir: "/cfg",
      passPassword: false,
    });
    expect(composed["PORT"]).toBe("9393");
    expect(composed["HUNT_ROOT"]).toBeUndefined();
    expect(composed["PATH"]).toBe("/usr/bin:/bin");
    expect(composed["HOME"]).toBe("/home/operator");
    expect(composed["ANTHROPIC_BASE_URL"]).toBe("https://api.example.invalid");
    expect(composed["CLAUDECODE"]).toBeUndefined();
    expect(composed["CLAUDE_CODE_ENTRYPOINT"]).toBeUndefined();
    expect(composed["CLAUDE_CODE_SSE_PORT"]).toBeUndefined();
    expect(composed["BASH_FUNC_x%%"]).toBeUndefined();
    expect("UNSET" in composed).toBe(false);
    // The installation is the CLI's, not the shell's.
    expect(composed["BIT_CONFIG_DIR"]).toBe("/cfg");
    expect(composed["BIT_PASSWORD"]).toBeUndefined();
  });

  test("a shell PORT never reaches the service, even with nothing in bit.env", () => {
    const composed = composeServiceEnvironment({
      shell,
      bitEnv: {},
      configDir: "/cfg",
      passPassword: true,
    });
    expect(composed["PORT"]).toBeUndefined();
  });

  test("the shell's BIT_PASSWORD goes over on start, and wins over bit.env's", () => {
    const composed = composeServiceEnvironment({
      shell,
      bitEnv: { BIT_PASSWORD: "from-bit-env" },
      configDir: "/cfg",
      passPassword: true,
    });
    expect(composed["BIT_PASSWORD"]).toBe("typed-in-the-shell");
    const withoutShell = composeServiceEnvironment({
      shell: { PATH: "/bin" },
      bitEnv: { BIT_PASSWORD: "from-bit-env" },
      configDir: "/cfg",
      passPassword: true,
    });
    expect(withoutShell["BIT_PASSWORD"]).toBe("from-bit-env");
    const notPassed = composeServiceEnvironment({
      shell,
      bitEnv: { BIT_PASSWORD: "from-bit-env" },
      configDir: "/cfg",
      passPassword: false,
    });
    expect(notPassed["BIT_PASSWORD"]).toBe("from-bit-env");
  });
});

describe("the unit", () => {
  test("./x, /abs/x and /abs/x/ are one installation with one name", () => {
    const parent = scratch();
    const absolute = join(parent, "x");
    const fromCwd = relative(process.cwd(), absolute);
    expect(fromCwd.startsWith("/")).toBe(false);
    const names = [
      unitName(resolveConfigDir(`./${fromCwd}`, {})),
      unitName(resolveConfigDir(absolute, {})),
      unitName(resolveConfigDir(`${absolute}/`, {})),
    ];
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^bit-[0-9a-f]{12}$/u);
    // The same once the folder exists (realpath, not a spelling).
    mkdirSync(absolute);
    expect(unitName(resolveConfigDir(`${absolute}/`, {}))).toBe(names[0] ?? "");
    expect(unitName(join(parent, "y"))).not.toBe(names[0]);
  });

  test("unitName itself resolves a relative path and a trailing slash", () => {
    const parent = scratch();
    const absolute = join(parent, "z");
    const fromCwd = relative(process.cwd(), absolute);
    expect(unitName(`./${fromCwd}`)).toBe(unitName(absolute));
    expect(unitName(fromCwd)).toBe(unitName(absolute));
    expect(unitName(`${absolute}/`)).toBe(unitName(absolute));
  });

  test("--config-dir wins over the shell's BIT_CONFIG_DIR, which wins over ~/.bit", () => {
    expect(
      resolveConfigDir("/flag", { BIT_CONFIG_DIR: "/shell", HOME: "/h" }),
    ).toBe("/flag");
    expect(
      resolveConfigDir(undefined, { BIT_CONFIG_DIR: "/shell", HOME: "/h" }),
    ).toBe("/shell");
    expect(
      resolveConfigDir(undefined, { BIT_CONFIG_DIR: "", HOME: "/h" }, true),
    ).toBe("/h/.bit");
    // From source, never ~/.bit: neither given is a refusal.
    expect(() =>
      resolveConfigDir(undefined, { BIT_CONFIG_DIR: "", HOME: "/h" }, false),
    ).toThrow("never falls back to ~/.bit");
    expect(() => resolveConfigDir(undefined, { HOME: "/h" }, false)).toThrow(
      "never falls back to ~/.bit",
    );
    expect(parseArguments(["--config-dir", "/a", "stop", "--yes"])).toEqual({
      command: "stop",
      operands: [],
      configDir: "/a",
      yes: true,
      follow: false,
    });
    expect(parseArguments(["restore", "b1", "--config-dir=/c"])).toMatchObject({
      command: "restore",
      operands: ["b1"],
      configDir: "/c",
    });
  });

  test("systemd-run gets every flag and no value of any variable", () => {
    const environment = composeServiceEnvironment({
      shell: {
        PATH: "/secret-path-value",
        ANTHROPIC_API_KEY: "sk-secret-value",
        BIT_PASSWORD: "password-value",
      },
      bitEnv: { PORT: "9393" },
      configDir: "/cfg",
      passPassword: true,
    });
    const args = systemdRunArguments({
      unit: "bit-0123456789ab",
      configDir: "/cfg",
      names: Object.keys(environment),
      windDownMs: 300_000,
      bun: "/usr/bin/bun",
      entry: "/prefix/dist/bit.js",
    });
    const line = args.join(" ");
    for (const value of Object.values(environment)) {
      if (value === "/cfg") continue;
      expect(line).not.toContain(value);
    }
    for (const expected of [
      "--user",
      "--unit=bit-0123456789ab",
      "--collect",
      "Restart=on-failure",
      "KillMode=mixed",
      "TimeoutStopSec=330",
      "RestartPreventExitStatus=3",
      "--working-directory=/cfg",
      "--setenv=PATH",
      "--setenv=ANTHROPIC_API_KEY",
      "--setenv=PORT",
      "--setenv=BIT_CONFIG_DIR",
    ]) {
      expect(args).toContain(expected);
    }
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "/usr/bin/bun",
      "/prefix/dist/bit.js",
      "serve",
      "--config-dir",
      "/cfg",
    ]);
    expect(timeoutStopSeconds(1)).toBe(31);
  });

  test("the password is handed over in a 0600 file serve deletes, never as a unit variable", () => {
    const configDir = scratch();
    const environment = handOffPassword(
      configDir,
      composeServiceEnvironment({
        shell: { PATH: "/bin", BIT_PASSWORD: "typed-just-now" },
        bitEnv: {},
        configDir,
        passPassword: true,
      }),
    );
    expect(Object.keys(environment)).not.toContain("BIT_PASSWORD");
    const args = systemdRunArguments({
      unit: unitName(configDir),
      configDir,
      names: Object.keys(environment),
      windDownMs: 1000,
      bun: "/usr/bin/bun",
      entry: "/prefix/dist/bit.js",
    });
    expect(args.join(" ")).not.toContain("BIT_PASSWORD");
    const file = join(configDir, PASSWORD_HANDOFF_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // `serve` reads it and leaves it: the server deletes it once the hash is stored.
    expect(readHandedOffPassword(configDir)).toBe("typed-just-now");
    expect(existsSync(file)).toBe(true);
    unlinkSync(file);
    expect(readHandedOffPassword(configDir)).toBe(undefined);
    // No password set: no file.
    handOffPassword(configDir, { PATH: "/bin" });
    expect(existsSync(file)).toBe(false);
  });
});

describe("the port check", () => {
  test("in use while something listens, free once it stops", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("someone else"),
    });
    const port = server.port ?? 0;
    expect(await portInUse(port)).toBe(true);
    await server.stop(true);
    expect(await portInUse(port)).toBe(false);
  });
});

describe("BIT_HOST in the CLI (round lan)", () => {
  // 127.0.0.2 stands in for a LAN address in what binds: it is not 127.0.0.1, and binding
  // it exposes nothing. 192.168.1.20 is used only where nothing is bound.
  test("the port check binds what the server will bind", async () => {
    expect(boundAddresses(undefined)).toEqual(["127.0.0.1"]);
    expect(boundAddresses("0.0.0.0")).toEqual(["0.0.0.0"]);
    expect(boundAddresses("::")).toEqual(["::"]);
    expect(boundAddresses("192.168.1.20")).toEqual([
      "127.0.0.1",
      "192.168.1.20",
    ]);
    const elsewhere = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("someone else"),
    });
    const port = elsewhere.port ?? 0;
    try {
      // Loopback alone is free; the exposed address is not.
      expect(await portInUse(port)).toBe(false);
      expect(await checkBind(port, "127.0.0.2")).toBe("in-use");
    } finally {
      await elsewhere.stop(true);
    }
    expect(await checkBind(port, "127.0.0.2")).toBe("free");
  });

  test("bit start starts with an address this machine does not have, and says so from the server (lan review L3)", async () => {
    // 192.0.2.0/24 is TEST-NET-1: never a local address.
    const configDir = await configFolder(["BIT_HOST=192.0.2.7"]);
    const port = Number(
      /PORT=(\d+)/u.exec(readFileSync(join(configDir, "bit.env"), "utf8"))?.[1],
    );
    const missing = missingAddress("192.0.2.7", port, "EADDRNOTAVAIL", 30);
    const fake = fakeHost({
      listening: () =>
        Promise.resolve({
          port,
          configured: "192.0.2.7",
          bound: ["127.0.0.1"],
          missing,
        }),
    });
    await start(configDir, fake.host);
    expect(fake.runs).toHaveLength(1);
    expect(fake.out).toContain(`  ${missing.sentence}`);
    expect(fake.out.join("\n")).not.toContain("http://192.0.2.7");
  });

  test("bit start refuses a port taken on the exposed address", async () => {
    const elsewhere = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("someone else"),
    });
    try {
      const configDir = scratch();
      writeFileSync(
        join(configDir, "bit.env"),
        `PORT=${String(elsewhere.port ?? 0)}\nBIT_HOST=127.0.0.2\n`,
        { mode: 0o600 },
      );
      const fake = fakeHost();
      const refusal = await rejection(start(configDir, fake.host));
      expect(refusal.message).toContain(
        `port ${String(elsewhere.port ?? 0)} is in use on 127.0.0.2 or loopback, so bit was not started.`,
      );
      expect(fake.runs).toEqual([]);
    } finally {
      await elsewhere.stop(true);
    }
  });

  const interfaces = {
    lo: [
      { address: "127.0.0.1", family: "IPv4", internal: true },
      { address: "::1", family: "IPv6", internal: true },
    ],
    wlan0: [
      { address: "192.168.1.20", family: "IPv4", internal: false },
      { address: "fe80::1c2:3ff:fe4:5", family: "IPv6", internal: false },
      { address: "fd00::20", family: "IPv6", internal: false },
    ],
  } as unknown as Parameters<typeof networkUrls>[2];

  test("the URLs another computer opens, for each kind of BIT_HOST", () => {
    expect(networkUrls(undefined, 9292, interfaces)).toEqual([]);
    expect(networkUrls("127.0.0.1", 9292, interfaces)).toEqual([]);
    expect(networkUrls("0.0.0.0", 9292, interfaces)).toEqual([
      "http://192.168.1.20:9292",
    ]);
    // Link-local IPv6 needs an interface name no address bar takes.
    expect(networkUrls("::", 9292, interfaces)).toEqual([
      "http://192.168.1.20:9292",
      "http://[fd00::20]:9292",
    ]);
    expect(networkUrls("192.168.1.20", 5000, interfaces)).toEqual([
      "http://192.168.1.20:5000",
    ]);
  });

  test("exposed, the lines carry the plain-HTTP warning; on loopback there are none", () => {
    expect(networkLines(undefined, 9292, interfaces)).toEqual([]);
    expect(networkLines("0.0.0.0", 9292, interfaces)).toEqual([
      "  on the network (BIT_HOST=0.0.0.0): http://192.168.1.20:9292",
      PLAIN_HTTP_WARNING,
    ]);
    expect(PLAIN_HTTP_WARNING).toContain(
      "the page and the password travel unencrypted on that network",
    );
  });

  test("bit status says where bit is reachable, and that it is plain HTTP", async () => {
    const configDir = await configFolder(["BIT_HOST=192.168.1.20"]);
    const port = Number(
      /PORT=(\d+)/u.exec(readFileSync(join(configDir, "bit.env"), "utf8"))?.[1],
    );
    const fake = fakeHost({
      unitStatus: () => RUNNING,
      health: () => Promise.resolve({ status: "ok", version: null }),
      listening: () =>
        Promise.resolve({
          port,
          configured: "192.168.1.20",
          bound: ["127.0.0.1", "192.168.1.20"],
          missing: null,
        }),
    });
    await status(configDir, fake.host);
    expect(fake.out.join("\n")).toContain(
      `  on the network (BIT_HOST=192.168.1.20): http://192.168.1.20:${String(port)}\n${PLAIN_HTTP_WARNING}`,
    );
  });

  test("bit status reports what the server bound, not what bit.env says (lan review L4)", async () => {
    // bit.env was edited to every interface while the server runs on an address it could
    // not bind: nothing answers on the network, and status must not list URLs.
    const configDir = await configFolder(["BIT_HOST=0.0.0.0"]);
    const port = Number(
      /PORT=(\d+)/u.exec(readFileSync(join(configDir, "bit.env"), "utf8"))?.[1],
    );
    const missing = missingAddress("192.168.0.186", port, "EADDRNOTAVAIL", 30);
    const fake = fakeHost({
      unitStatus: () => RUNNING,
      health: () => Promise.resolve({ status: "ok", version: null }),
      listening: () =>
        Promise.resolve({
          port,
          configured: "192.168.0.186",
          bound: ["127.0.0.1"],
          missing,
        }),
    });
    await status(configDir, fake.host);
    const said = fake.out.join("\n");
    expect(said).not.toContain("on the network (");
    expect(said).not.toContain("http://192.168.");
    expect(said).toContain(`  ${missing.sentence}`);
    expect(said).toContain(
      "  bit.env now says BIT_HOST=0.0.0.0; that applies at the next start: bit stop, then bit start",
    );
  });

  test("not running, bit status names BIT_HOST as bit.env's, for the next start", async () => {
    const configDir = await configFolder(["BIT_HOST=192.168.1.20"]);
    const fake = fakeHost();
    await status(configDir, fake.host);
    const said = fake.out.join("\n");
    expect(said).toContain(
      "  on the network: BIT_HOST=192.168.1.20 in bit.env, from the next start; bit is not running",
    );
    expect(said).not.toContain("http://192.168.1.20");
  });

  test("the lines from a server's answer: bound URLs, a missing address, a changed bit.env", () => {
    const answer: Listening = {
      port: 9292,
      configured: "::",
      bound: ["::"],
      missing: null,
    };
    expect(listeningLines(answer, "::", interfaces)).toEqual([
      "  on the network (BIT_HOST=::): http://192.168.1.20:9292, http://[fd00::20]:9292",
      PLAIN_HTTP_WARNING,
    ]);
    expect(
      listeningLines(
        { port: 9292, configured: null, bound: ["127.0.0.1"], missing: null },
        undefined,
        interfaces,
      ),
    ).toEqual([]);
  });

  test("unset, bit status says nothing about the network", async () => {
    const configDir = await configFolder();
    const fake = fakeHost();
    await status(configDir, fake.host);
    expect(fake.out.join("\n")).not.toContain("on the network");
  });
});

describe("what a stop would interrupt", () => {
  test("running goals across targets, and owned-process records", async () => {
    const root = scratch();
    const roots = fleetRootsAt(root);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fleet = yield* FleetStore;
          for (const targetId of ["alpha", "beta"]) {
            yield* fleet.register({
              targetId,
              name: targetId,
              scopeNote: "fixture",
            });
          }
          yield* fleet.migrateFleet();
        }).pipe(Effect.provide(FleetStore.layer(roots))),
      ),
    );
    const goal = (targetId: string, id: string, status: string) => {
      const database = new Database(
        join(roots.huntRoot, targetId, "hunt.sqlite"),
      );
      // Only the columns without a default; the rest take theirs.
      const columns = database
        .query<
          { name: string; notnull: number; dflt_value: unknown; pk: number },
          []
        >("PRAGMA table_info(goals)")
        .all()
        .filter((column) => column.notnull === 1 && column.dflt_value === null);
      const values: Record<string, string | number> = {};
      for (const column of columns) {
        values[column.name] =
          column.name === "id"
            ? id
            : column.name === "target_id"
              ? targetId
              : column.name === "status"
                ? status
                : column.name.endsWith("_at")
                  ? 1
                  : "x";
      }
      values["status"] = status;
      const names = Object.keys(values);
      database.run(
        `INSERT INTO goals (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        Object.values(values),
      );
      database.close();
    };
    goal("alpha", "goal_a", "running");
    goal("alpha", "goal_b", "ended");
    goal("beta", "goal_c", "paused");
    expect(await runningActivity(roots)).toEqual({ goals: 1, agents: 0 });
    const records = join(root, "harness", "owned-processes");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, "123.json"), "{}");
    writeFileSync(join(records, "note.txt"), "");
    expect(await runningActivity(roots)).toEqual({ goals: 1, agents: 1 });
  });
});

/* ── Follow-ups S: the release review's leftovers ─────────────────────────────── */

const STOPPED: UnitStatus = {
  active: "inactive",
  sub: "dead",
  restarts: 0,
  since: "",
};
const RUNNING: UnitStatus = {
  active: "active",
  sub: "running",
  restarts: 0,
  since: "Fri 2026-12-18 10:00:00 CET",
};

/** A fake machine: systemd, health and the terminal, recorded. */
const fakeHost = (overrides: Partial<Host> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const runs: { args: string[]; environment: Record<string, string> }[] = [];
  const stops: string[] = [];
  const questions: string[] = [];
  let clock = 0;
  let launched = false;
  const host: Host = {
    shell: { PATH: "/usr/bin:/bin", HOME: "/home/nobody-here" },
    systemdRun: (args, environment) => {
      runs.push({ args: [...args], environment: { ...environment } });
      launched = true;
      return { status: 0, stderr: "" };
    },
    unitStatus: () => STOPPED,
    stopUnit: (unit) => {
      stops.push(unit);
      return { status: 0, stderr: "" };
    },
    exitStatus: () => undefined,
    // Up as soon as systemd-run has started it.
    health: () =>
      Promise.resolve(launched ? { status: "ok", version: null } : undefined),
    // A server that gives no listening answer: the lines fall back to bit.env.
    listening: () => Promise.resolve(undefined),
    journal: () => "(the journal)",
    confirm: (question) => {
      questions.push(question);
      return Promise.resolve(false);
    },
    out: (line) => {
      out.push(line);
    },
    err: (line) => {
      err.push(line);
    },
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    ...overrides,
  };
  return {
    host,
    out,
    err,
    runs,
    stops,
    questions,
    launched: () => launched,
    clock: () => clock,
  };
};

/** A config folder with a free port in its bit.env, so no real bit is in the way. */
const configFolder = async (lines: readonly string[] = []) => {
  const configDir = scratch();
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(""),
  });
  const port = probe.port ?? 0;
  await probe.stop(true);
  writeFileSync(
    join(configDir, "bit.env"),
    [`PORT=${String(port)}`, ...lines].join("\n"),
    { mode: 0o600 },
  );
  return configDir;
};

const rejection = async (promise: Promise<unknown>): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
  throw new Error("resolved, but should have been refused");
};

describe("paths in bit.env are one folder from every shell (review M1)", () => {
  test("a relative HUNT_ROOT is under the config folder, not the shell's folder; ~/ is home", async () => {
    const configDir = await configFolder(["HUNT_ROOT=targets-elsewhere"]);
    expect(process.cwd()).not.toBe(configDir);
    expect(installation(configDir, false, { HOME: "/h" }).roots).toEqual({
      configDir,
      huntRoot: join(configDir, "targets-elsewhere"),
    });
    writeFileSync(join(configDir, "bit.env"), 'HUNT_ROOT="~/hunt"\n');
    expect(installation(configDir, false, { HOME: "/h" }).roots.huntRoot).toBe(
      "/h/hunt",
    );
  });

  test("bit backup from another folder backs up the targets, and status names the folder", async () => {
    const configDir = await configFolder(["HUNT_ROOT=targets-elsewhere"]);
    const roots = { configDir, huntRoot: join(configDir, "targets-elsewhere") };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fleet = yield* FleetStore;
          yield* fleet.register({
            targetId: "alpha",
            name: "alpha",
            scopeNote: "fixture",
          });
          yield* fleet.migrateFleet();
        }).pipe(Effect.provide(FleetStore.layer(roots))),
      ),
    );
    const fake = fakeHost();
    const taken = await backup(configDir, fake.host);
    expect(taken.manifest.files.map((file) => file.path)).toEqual([
      "control.sqlite",
      "targets/alpha/hunt.sqlite",
    ]);
    await status(configDir, fake.host);
    expect(fake.out.at(-1)).toContain(
      `  targets:   ${join(configDir, "targets-elsewhere")}\n`,
    );
  });

  test("--config-dir ~/x and a relative one resolve as the loader resolves them", () => {
    expect(resolveConfigDir("~/x", { HOME: "/h" })).toBe("/h/x");
    expect(resolveConfigDir("~", { HOME: "/h" })).toBe("/h");
    expect(resolveConfigDir("cfg/./", { HOME: "/h" })).toBe(
      join(process.cwd(), "cfg"),
    );
    expect(
      resolveConfigDir(undefined, { BIT_CONFIG_DIR: "~/c", HOME: "/h" }),
    ).toBe("/h/c");
  });
});

describe("what the service never inherits (review L4, L5)", () => {
  test("systemd's per-unit variables and a parent session's markers are dropped; logins are kept", () => {
    const composed = composeServiceEnvironment({
      shell: {
        PATH: "/bin",
        HOME: "/h",
        ANTHROPIC_API_KEY: "sk-kept",
        ANTHROPIC_BASE_URL: "https://kept.invalid",
        CLAUDE_CONFIG_DIR: "/h/.claude-kept",
        ZAI_API_KEY: "kept",
        GIT_EDITOR: "true",
        INVOCATION_ID: "6cca5dc838a84b19875cfb6faf1f738f",
        JOURNAL_STREAM: "10:34099",
        MEMORY_PRESSURE_WATCH:
          "/sys/fs/cgroup/…/org.gnome.Shell@ubuntu.service/memory.pressure",
        MEMORY_PRESSURE_WRITE: "c29tZQ==",
        SYSTEMD_EXEC_PID: "4622",
        MANAGERPID: "1827",
        MANAGERPIDFDID: "41112",
        NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
        LISTEN_FDS: "1",
        LISTEN_PID: "1",
        LISTEN_FDNAMES: "x",
        WATCHDOG_USEC: "1",
        WATCHDOG_PID: "1",
        CLAUDE_AGENT_SDK_VERSION: "0.3.321",
        CLAUDE_EFFORT: "high",
        CLAUDE_PID: "1234",
        AI_AGENT: "claude-code_2-1-351_agent",
        NoDefaultCurrentDirectoryInExePath: "1",
        CLAUDE_CODE_SESSION_ID: "s",
        CLAUDE_CODE_SESSION_ATTENDED: "1",
        CLAUDE_CODE_EXECPATH: "/x/claude",
        CLAUDE_CODE_CHILD_SESSION: "1",
        CLAUDE_CODE_CHILD_NOTES_DIR: "/x/notes",
        CLAUDE_CODE_MESSAGING_SOCKET: "/x/sock",
        CLAUDE_CODE_MESSAGING_TOKEN: "m",
        CLAUDE_CODE_PERSONS_COREDUMP_FILTER: "1",
        CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: "1",
        T3CODE_THREAD_ID: "t",
      },
      bitEnv: {},
      configDir: "/cfg",
      passPassword: false,
    });
    expect(Object.keys(composed).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "BIT_CONFIG_DIR",
      "CLAUDE_CONFIG_DIR",
      "GIT_EDITOR",
      "HOME",
      "PATH",
      "ZAI_API_KEY",
    ]);
  });
});

describe("Claude Code's login variables (fus review L4)", () => {
  test("pass on to the service, as from source, while the session markers do not", () => {
    const logins = Object.fromEntries(
      CLAUDE_CODE_LOGIN_NAMES.map((name) => [name, `${name}-value`]),
    );
    const composed = composeServiceEnvironment({
      shell: {
        PATH: "/bin",
        ...logins,
        CLAUDE_CODE_SESSION_ID: "s",
        CLAUDE_CODE_ENTRYPOINT: "cli",
      },
      bitEnv: {},
      configDir: "/cfg",
      passPassword: false,
    });
    for (const name of CLAUDE_CODE_LOGIN_NAMES) {
      expect(composed[name]).toBe(`${name}-value`);
    }
    expect(composed["CLAUDE_CODE_SESSION_ID"]).toBeUndefined();
    expect(composed["CLAUDE_CODE_ENTRYPOINT"]).toBeUndefined();
  });
});

describe("bit start (review L2, L9, n3)", () => {
  test("the password goes into the hand-off file, never into --setenv or the unit's environment", async () => {
    const configDir = await configFolder();
    const fake = fakeHost();
    fake.host = {
      ...fake.host,
      shell: { ...fake.host.shell, BIT_PASSWORD: "typed-just-now" },
    };
    await start(configDir, fake.host);
    expect(fake.runs).toHaveLength(1);
    const [run] = fake.runs;
    expect(run?.args.filter((arg) => arg.includes("BIT_PASSWORD"))).toEqual([]);
    expect(Object.keys(run?.environment ?? {})).not.toContain("BIT_PASSWORD");
    expect(JSON.stringify(run)).not.toContain("typed-just-now");
    expect(readFileSync(join(configDir, PASSWORD_HANDOFF_FILE), "utf8")).toBe(
      "typed-just-now",
    );
    expect(fake.out.join("\n")).toContain(" is running at http://127.0.0.1:");
  });

  test("a systemd-run that fails takes the hand-off file with it and says the password was not stored", async () => {
    const configDir = await configFolder();
    const fake = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "typed-just-now" },
      systemdRun: () => ({ status: 1, stderr: "Failed to connect to bus" }),
    });
    const refusal = await rejection(start(configDir, fake.host));
    expect(refusal.message).toBe(
      `systemd-run could not start ${unitName(configDir)}: Failed to connect to bus\nThe password you set was not stored; set it again with the next start: BIT_PASSWORD=… bit start`,
    );
    expect(existsSync(join(configDir, PASSWORD_HANDOFF_FILE))).toBe(false);
  });

  test("a service that exits while starting is reported at once, with its status, and the password is not left behind", async () => {
    const configDir = await configFolder();
    let launched = false;
    const fake = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "typed-just-now" },
      systemdRun: () => {
        launched = true;
        return { status: 0, stderr: "" };
      },
      health: () => Promise.resolve(undefined),
      // Exit 3: no restart, and `--collect` unloads it.
      unitStatus: () => STOPPED,
      exitStatus: () => (launched ? 3 : undefined),
    });
    const refusal = await rejection(start(configDir, fake.host));
    expect(fake.clock()).toBe(0);
    expect(fake.err[0]).toBe(
      `bit exited with status 3 while starting (${unitName(configDir)}). The last lines of its log:`,
    );
    expect(refusal.message).toBe(
      `see: journalctl --user -u ${unitName(configDir)}\nThe password you set was not stored; set it again with the next start: BIT_PASSWORD=… bit start`,
    );
    expect(existsSync(join(configDir, PASSWORD_HANDOFF_FILE))).toBe(false);
  });

  test("a service systemd is restarting is stopped, not left looping behind the refusal", async () => {
    const configDir = await configFolder();
    let launched = false;
    const fake = fakeHost({
      systemdRun: () => {
        launched = true;
        return { status: 0, stderr: "" };
      },
      health: () => Promise.resolve(undefined),
      unitStatus: () =>
        launched ? { ...RUNNING, sub: "auto-restart", restarts: 1 } : STOPPED,
      exitStatus: () => 1,
    });
    await rejection(start(configDir, fake.host));
    expect(fake.stops).toEqual([unitName(configDir)]);
    expect(fake.err[0]).toBe(
      `bit exited with status 1 while starting (${unitName(configDir)}), and its restarts were stopped. The last lines of its log:`,
    );
  });

  test("a service still starting after the minute keeps the hand-off file: it may yet store it", async () => {
    const configDir = await configFolder();
    let launched = false;
    const fake = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "typed-just-now" },
      systemdRun: () => {
        launched = true;
        return { status: 0, stderr: "" };
      },
      health: () => Promise.resolve(undefined),
      unitStatus: () => (launched ? RUNNING : STOPPED),
    });
    const refusal = await rejection(start(configDir, fake.host));
    expect(fake.clock()).toBe(60_000);
    expect(fake.err[0]).toContain("within 60 s and is still starting");
    // Said, so the operator knows the password may still be applied (fus review n3).
    expect(refusal.message).toBe(
      `see: journalctl --user -u ${unitName(configDir)}\nThe password you set is waiting in the hand-off file: bit stores it if it comes up, and it then replaces the stored one.`,
    );
    expect(existsSync(join(configDir, PASSWORD_HANDOFF_FILE))).toBe(true);
  });

  test("a leftover hand-off file is never applied silently: a start that sets no password is refused", async () => {
    const configDir = await configFolder();
    const file = join(configDir, PASSWORD_HANDOFF_FILE);
    writeFileSync(file, "typed-days-ago", { mode: 0o600 });
    utimesSync(
      file,
      new Date("2026-12-01T10:00:00Z"),
      new Date("2026-12-01T10:00:00Z"),
    );
    const fake = fakeHost();
    const refusal = await rejection(start(configDir, fake.host));
    expect(refusal.message).toBe(
      `${file} holds a password an earlier bit start handed over at 2026-12-01T10:00:00.000Z, and the server never stored it, so bit was not started. To set it: BIT_PASSWORD=… bit start. To keep the password already stored, delete that file and start again.`,
    );
    expect(fake.runs).toEqual([]);
    // Setting a password again replaces it.
    const again = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "typed-now" },
    });
    await start(configDir, again.host);
    expect(readFileSync(file, "utf8")).toBe("typed-now");
  });
});

describe("bit restore (review L3, n5, n6, n7)", () => {
  /** An installation with one target and one manual backup of it. */
  const withBackup = async () => {
    const configDir = await configFolder();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fleet = yield* FleetStore;
          yield* fleet.register({
            targetId: "alpha",
            name: "alpha",
            scopeNote: "fixture",
          });
          yield* fleet.migrateFleet();
        }).pipe(Effect.provide(FleetStore.layer(fleetRootsAt(configDir)))),
      ),
    );
    const taken = await backup(configDir, fakeHost().host);
    return { configDir, directory: taken.directory };
  };
  const restoredAside = (configDir: string) =>
    readdirSync(join(configDir, "backups")).filter((name) =>
      name.endsWith("-before-restore"),
    );

  test("a backup named through a symlink is described and confirmed like any other", async () => {
    const { configDir, directory } = await withBackup();
    const link = join(scratch(), "a-link");
    symlinkSync(directory, link);
    for (const named of [link, relative(process.cwd(), directory)]) {
      const fake = fakeHost();
      expect(await restore(configDir, named, false, fake.host)).toBe(
        "declined",
      );
      expect(fake.questions).toEqual(["restore it?"]);
      expect(fake.out[0]).toStartWith(`restoring ${directory}: taken `);
    }
    expect(restoredAside(configDir)).toEqual([]);
  });

  test("a backup with a different server password says so before the question (lan review n2)", async () => {
    const { configDir, directory } = await withBackup();
    const setPassword = (password: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fleet = yield* FleetStore;
            yield* fleet.setSetting(
              PASSWORD_SETTING_KEY,
              yield* Effect.promise(() => Bun.password.hash(password)),
            );
          }).pipe(Effect.provide(FleetStore.layer(fleetRootsAt(configDir)))),
        ),
      );
    // The backup was taken with no password stored; one stored since.
    await setPassword("today");
    const none = fakeHost();
    await restore(configDir, directory, false, none.host);
    expect(none.out).toContain(
      "the backup holds no server password: the next start generates a new one and prints it once.",
    );
    // A backup taken under one password, and the password changed since.
    const taken = await backup(configDir, fakeHost().host);
    await setPassword("changed-since");
    const changed = fakeHost();
    await restore(configDir, taken.directory, false, changed.host);
    expect(changed.out).toContain(
      "the backup holds a different server password from the one in use now: after the restore, the password from the time of the backup applies again. To keep today's instead: BIT_PASSWORD=… bit start after the restore.",
    );
    // The same password: nothing said.
    const same = await backup(configDir, fakeHost().host);
    const unchanged = fakeHost();
    await restore(configDir, same.directory, false, unchanged.host);
    expect(unchanged.out.join("\n")).not.toContain("server password");
  });

  test("a bare name is a folder under <config>/backups, whatever the shell's folder", async () => {
    const { configDir, directory } = await withBackup();
    const name = directory.split("/").at(-1) ?? "";
    const fake = fakeHost({ confirm: () => Promise.resolve(true) });
    expect(await restore(configDir, name, false, fake.host)).toBe("restored");
    const missing = await rejection(
      restore(configDir, "20990101T000000Z-v9", true, fakeHost().host),
    );
    expect(missing.message).toStartWith(
      `${join(configDir, "backups", "20990101T000000Z-v9")} is not a backup`,
    );
  });

  test("another config folder's backup is refused before anything about it is printed", async () => {
    const { directory } = await withBackup();
    const other = await configFolder();
    const fake = fakeHost();
    const refusal = await rejection(
      restore(other, directory, false, fake.host),
    );
    expect(refusal.message).toContain("is a backup of ");
    expect(fake.out).toEqual([]);
    expect(fake.questions).toEqual([]);
  });

  test("answering no exits with the same status for stop, restore and upgrade", async () => {
    const { configDir, directory } = await withBackup();
    // An agent record, so stop has something to ask about.
    const records = join(configDir, "harness", "owned-processes");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, "123.json"), "{}");
    const running = fakeHost({ unitStatus: () => RUNNING });
    expect(await main(["stop", "--config-dir", configDir], running.host)).toBe(
      DECLINED_STATUS,
    );
    const tgz = join(scratch(), "bit-9.9.9.tgz");
    writeFileSync(tgz, "");
    expect(
      await main(["upgrade", tgz, "--config-dir", configDir], running.host),
    ).toBe(DECLINED_STATUS);
    expect(
      await main(
        ["restore", directory, "--config-dir", configDir],
        fakeHost().host,
      ),
    ).toBe(DECLINED_STATUS);
    expect(DECLINED_STATUS).toBe(1);
    expect(running.stops).toEqual([]);
  });

  test("from source, an installed bit's folder is refused by every command (review L8)", async () => {
    const configDir = await configFolder();
    writeFileSync(join(configDir, "version"), "0.0.1\n");
    const refusal = await rejection(
      main(["status", "--config-dir", configDir], fakeHost().host),
    );
    expect(refusal.message).toContain(
      `${configDir} belongs to an installed bit`,
    );
  });
});

describe("Follow-ups S review leftovers (round lan)", () => {
  test("serve hands the password to the server and leaves the hand-off file for it (fus review S-L3)", async () => {
    const configDir = await configFolder();
    handOffPassword(configDir, { BIT_PASSWORD: "typed-for-this-start" });
    const file = join(configDir, PASSWORD_HANDOFF_FILE);
    // A server module that stores nothing: it records what it was given and returns, as a
    // server that failed before storing the hash would.
    const seen = join(scratch(), "seen.json");
    const server = join(scratch(), "fake-main.ts");
    writeFileSync(
      server,
      `import { existsSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ password: process.env["BIT_PASSWORD"], file: existsSync(${JSON.stringify(file)}) }));\n`,
    );
    const saved = { ...process.env };
    try {
      await serve(configDir, server);
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, saved);
    }
    expect(JSON.parse(readFileSync(seen, "utf8")) as unknown).toEqual({
      password: "typed-for-this-start",
      file: true,
    });
    // Not stored, so still there for the next start.
    expect(readFileSync(file, "utf8")).toBe("typed-for-this-start");
  });

  test("a release may use its own folder: stamped, the CLI reads one holding version (fus review S-L2)", async () => {
    // The exception is the stamp, so the CLI runs as the release script builds it: with
    // `__BIT_RELEASE_VERSION__` defined. `status` only reads the unit and the folder.
    const configDir = await configFolder();
    writeFileSync(join(configDir, "version"), "0.0.1\n");
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        '__BIT_RELEASE_VERSION__="9.9.9-test"',
        join(import.meta.dir, "bit.ts"),
        "status",
        "--config-dir",
        configDir,
      ],
      {
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: scratch() },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(err).not.toContain("belongs to an installed bit");
    expect(out).toContain(
      "version:   9.9.9-test installed; last ran here: 0.0.1",
    );
    expect(code).toBe(0);
  }, 60_000);

  test("a password typed while bit runs is refused out loud, not dropped (fus review L5)", async () => {
    const configDir = await configFolder();
    const typed = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "typed-too-late" },
      unitStatus: () => RUNNING,
      health: () => Promise.resolve({ status: "ok", version: null }),
    });
    const refusal = await rejection(
      main(["start", "--config-dir", configDir], typed.host),
    );
    expect(refusal.status).toBe(1);
    expect(refusal.message).toContain(
      "so the password in BIT_PASSWORD was not applied: bit reads it only when it starts. To apply it: bit stop, then BIT_PASSWORD=… bit start",
    );
    expect(typed.runs).toEqual([]);
    expect(existsSync(join(configDir, PASSWORD_HANDOFF_FILE))).toBe(false);
    // Without a typed password, a running bit is only reported.
    const plain = fakeHost({ unitStatus: () => RUNNING });
    expect(await main(["start", "--config-dir", configDir], plain.host)).toBe(
      0,
    );
    expect(plain.out[0]).toStartWith("bit is already running");
  });

  test("the password it already has, typed while bit runs, is said and exits 0 (lan review n1)", async () => {
    const configDir = await configFolder();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fleet = yield* FleetStore;
          yield* fleet.setSetting(
            PASSWORD_SETTING_KEY,
            yield* Effect.promise(() => Bun.password.hash("already-stored")),
          );
        }).pipe(Effect.provide(FleetStore.layer(fleetRootsAt(configDir)))),
      ),
    );
    const same = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "already-stored" },
      unitStatus: () => RUNNING,
      health: () => Promise.resolve({ status: "ok", version: null }),
    });
    expect(await main(["start", "--config-dir", configDir], same.host)).toBe(0);
    expect(same.out.join("\n")).toContain(
      "; BIT_PASSWORD is the password it already has, so nothing changes",
    );
    expect(same.out.join("\n")).not.toContain("was not applied");
    expect(same.runs).toEqual([]);
    // Another password is still refused out loud.
    const other = fakeHost({
      shell: { PATH: "/bin", HOME: "/h", BIT_PASSWORD: "something-else" },
      unitStatus: () => RUNNING,
      health: () => Promise.resolve({ status: "ok", version: null }),
    });
    const refusal = await rejection(
      main(["start", "--config-dir", configDir], other.host),
    );
    expect(refusal.message).toContain("was not applied");
  });

  test("a failed start shows only its own run's log lines (fus review n4)", async () => {
    const configDir = await configFolder();
    let launched = false;
    const asked: (number | undefined)[] = [];
    const fake = fakeHost({
      systemdRun: () => {
        launched = true;
        return { status: 0, stderr: "" };
      },
      health: () => Promise.resolve(undefined),
      unitStatus: () => (launched ? STOPPED : STOPPED),
      exitStatus: () => 3,
      journal: (_unit, _lines, sinceMs) => {
        asked.push(sinceMs);
        return "(this run)";
      },
    });
    await rejection(start(configDir, fake.host));
    expect(asked).toEqual([0]);
    expect(
      journalArguments("bit-x", { lines: 30, sinceMs: 1_766_100_000_999 }),
    ).toEqual([
      "journalctl",
      "--user",
      "-u",
      "bit-x",
      "--since=@1766100000.999",
      "-n",
      "30",
    ]);
    // To the millisecond: a stop that ended earlier in the same second is not this run's.
    expect(journalArguments("bit-x", { sinceMs: 1_766_100_000_050 })).toEqual([
      "journalctl",
      "--user",
      "-u",
      "bit-x",
      "--since=@1766100000.050",
    ]);
  });

  test("the journal's exit status is the last one logged, not the first (fus review n1, O5)", () => {
    const json = [
      JSON.stringify({ MESSAGE: "started" }),
      JSON.stringify({ EXIT_STATUS: "1", MESSAGE: "failed" }),
      "not json",
      JSON.stringify({ EXIT_STATUS: "3", MESSAGE: "failed again" }),
      "",
    ].join("\n");
    expect(lastExitStatus(json)).toBe(3);
    expect(
      lastExitStatus(JSON.stringify({ MESSAGE: "clean" })),
    ).toBeUndefined();
  });

  test("bit status on a malformed bit.env names the line, and does not say bit did not start (fus review n5)", async () => {
    const configDir = await configFolder([
      "# a comment",
      "PLANNER_ROUND_BUDGET=lots",
    ]);
    const fake = fakeHost();
    const refusal = await rejection(
      main(["status", "--config-dir", configDir], fake.host),
    );
    expect(refusal.message).toStartWith(
      `nothing was done: ${join(configDir, "bit.env")} holds a value bit cannot read.\n  PLANNER_ROUND_BUDGET='lots': expected a positive whole number.`,
    );
    expect(refusal.message).toEndWith("(bit.env line 3)");
    expect(refusal.message).not.toContain("did not start");
    const starting = await rejection(start(configDir, fakeHost().host));
    expect(starting.message).toStartWith("bit did not start: ");
  });

  test("restore says what a manual and a pre-release backup hold, with no vunknown (fus review n2)", () => {
    const of = (
      reason: "manual" | "upgrade",
      fromVersion: string,
      toVersion: string,
    ) =>
      backupFrom({
        directory: "/x",
        manifest: {
          reason,
          fromVersion,
          toVersion,
          createdAt: "2026-12-19T00:00:00.000Z",
          files: [],
        },
      } as unknown as Parameters<typeof backupFrom>[0]);
    expect(of("upgrade", "1.0.0", "1.1.0")).toBe(
      "before v1.1.0 ran on data from v1.0.0",
    );
    expect(of("manual", "1.1.0", "1.1.0")).toBe(
      "a copy of data from v1.1.0, taken by v1.1.0",
    );
    expect(of("manual", "unknown", "source")).toBe(
      "a copy of data from before any release ran here, taken by bit run from source",
    );
    for (const said of [
      of("manual", "unknown", "source"),
      of("upgrade", "unknown", "1.0.0"),
    ]) {
      expect(said).not.toContain("vunknown");
      expect(said).not.toContain("vsource");
    }
  });
});
