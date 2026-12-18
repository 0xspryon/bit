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
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { ENV_NAMES, renderEnvExample } from "@bit/env";
import { FleetStore, fleetRootsAt } from "@bit/server/fleet";
import { Effect } from "effect";

import { runningActivity } from "./activity";
import { parseArguments, resolveConfigDir } from "./bit";
import { bitEnvTemplate, parseBitEnv } from "./bitEnv";
import { composeServiceEnvironment } from "./environment";
import {
  PASSWORD_HANDOFF_FILE,
  handOffPassword,
  takeHandedOffPassword,
} from "./passwordHandoff";
import { portInUse } from "./port";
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
    expect(takeHandedOffPassword(configDir)).toBe("typed-just-now");
    expect(existsSync(file)).toBe(false);
    expect(takeHandedOffPassword(configDir)).toBe(undefined);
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
