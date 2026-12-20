import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import {
  BIT_ONLY_NAMES,
  CATALOGUE,
  ENV_NAMES,
  SECRET_NAMES,
  literalDefault,
} from "./catalogue";
import {
  ALL_KEYS,
  EnvironmentError,
  ignoredSettings,
  loadSettings,
  loadSettingsSync,
} from "./load";

/**
 * A source run's environment always names its config folder (release design §1): from
 * source an unset one is refused, which has tests of its own below.
 */
const CONFIG_DIR = "/data/bit";

const withConfigDir = (
  environment: Record<string, string | undefined>,
): Record<string, string | undefined> => {
  if (!("BIT_CONFIG_DIR" in environment)) {
    environment["BIT_CONFIG_DIR"] = CONFIG_DIR;
  }
  return environment;
};

const load = (environment: Record<string, string | undefined>) =>
  loadSettingsSync(ALL_KEYS, {
    environment: withConfigDir(environment),
    cwd: "/srv/bit",
  });

const refusal = (
  environment: Record<string, string | undefined>,
): EnvironmentError => {
  const result = Effect.runSync(
    Effect.result(
      loadSettings(ALL_KEYS, {
        environment: withConfigDir(environment),
        cwd: "/srv/bit",
      }),
    ),
  );
  if (result._tag === "Success") throw new Error("loaded, but should not have");
  return result.failure;
};

describe("the catalogue", () => {
  test("names each variable once", () => {
    expect(new Set(ENV_NAMES).size).toBe(ENV_NAMES.length);
    expect(ENV_NAMES.length).toBeGreaterThanOrEqual(15);
  });

  test("every entry is bit's own, and the password and the error DSN are its secrets", () => {
    expect(BIT_ONLY_NAMES).toEqual(ENV_NAMES);
    expect(SECRET_NAMES).toEqual(["BIT_PASSWORD", "BIT_ERROR_DSN"]);
  });

  test("every entry has a one-line description", () => {
    for (const entry of Object.values(CATALOGUE)) {
      expect(entry.description.length, entry.name).toBeGreaterThan(10);
      expect(entry.description.includes("\n"), entry.name).toBe(false);
    }
  });

  test("a literal default is readable without loading", () => {
    expect(literalDefault("plannerRoundBudget")).toBe(50);
    expect(literalDefault("goalBriefingMaxChars")).toBe(320_000);
    expect(() => literalDefault("huntRoot")).toThrow(/computed/);
  });
});

describe("an unset variable takes its default", () => {
  test("with nothing set, every default", () => {
    const settings = load({ HOME: "/home/operator" });
    expect(settings.password).toBeUndefined();
    expect(settings.serverUrl).toBeUndefined();
    expect(settings.configDir).toBe(CONFIG_DIR);
    expect(settings.huntRoot).toBe(`${CONFIG_DIR}/targets`);
    expect(settings.workspaceRoot).toBe("/home/operator");
    expect(settings.port).toBe(9292);
    expect(settings.harness).toBeUndefined();
    expect(settings.reconcileOnStart).toBe(true);
    expect(settings.continuation).toBe("unset");
    expect(settings.continueOnStart).toBe(true);
    expect(settings.plannerRoundBudget).toBe(50);
    expect(settings.goalBriefingMaxChars).toBe(320_000);
    expect(settings.uploadMaxBytes).toBe(50 * 1024 * 1024);
    expect(settings.uploadMaxFiles).toBe(100);
    expect(settings.uploadMaxImageBytes).toBe(10 * 1024 * 1024);
    expect(settings.uploadMaxTotalBytes).toBe(100 * 1024 * 1024);
    expect(settings.errorDsn).toBeUndefined();
    expect(settings.errorEnvironment).toBe("development");
  });

  test("the workspace root falls back to the working directory without HOME", () => {
    expect(load({}).workspaceRoot).toBe("/srv/bit");
    expect(load({ HOME: "" }).workspaceRoot).toBe("/srv/bit");
  });

  test("an empty value is unset, so `.env.example`'s lines copy as they are", () => {
    const settings = load({
      PORT: "",
      GOAL_BRIEFING_MAX_CHARS: "",
      HARNESS: "",
      CONTINUATION: "",
      RECONCILE_ON_START: "",
    });
    expect(settings.port).toBe(9292);
    expect(settings.goalBriefingMaxChars).toBe(320_000);
    expect(settings.harness).toBeUndefined();
    expect(settings.continuation).toBe("unset");
    expect(settings.reconcileOnStart).toBe(true);
  });
});

describe("BIT_CONFIG_DIR and the released build (release design §1)", () => {
  test("a source run with BIT_CONFIG_DIR unset is refused, naming it", () => {
    const r = Effect.runSync(
      Effect.result(
        loadSettings(["configDir", "huntRoot"], {
          environment: { HOME: "/h" },
          released: false,
        }),
      ),
    );
    if (r._tag === "Success") throw new Error("loaded, but should not have");
    // One problem, not two: HUNT_ROOT's default is missing for the same reason.
    expect(r.failure.problems.map((p) => p.name)).toEqual(["BIT_CONFIG_DIR"]);
    expect(r.failure.message).toBe(
      [
        "bit did not start: an environment variable is not set.",
        "  BIT_CONFIG_DIR is not set: expected a folder — bit run from source never falls back to ~/.bit. Set it.",
      ].join("\n"),
    );
  });

  test("the default is a release's: loading from source never says ~/.bit unasked", () => {
    // `released` defaults to false, so a caller that forgets it is refused, not defaulted.
    const r = Effect.runSync(
      Effect.result(
        loadSettings(["huntRoot"], { environment: { HOME: "/h" } }),
      ),
    );
    expect(r._tag).toBe("Failure");
  });

  test("a released build defaults BIT_CONFIG_DIR to ~/.bit and HUNT_ROOT under it", () => {
    const s = loadSettingsSync(["configDir", "huntRoot", "port"], {
      environment: { HOME: "/h" },
      released: true,
    });
    expect([s.configDir, s.huntRoot, s.port]).toEqual([
      "/h/.bit",
      "/h/.bit/targets",
      9292,
    ]);
  });

  test("HUNT_ROOT follows a set BIT_CONFIG_DIR, and a set HUNT_ROOT wins", () => {
    expect(
      loadSettingsSync(["huntRoot"], { environment: { BIT_CONFIG_DIR: "/x" } })
        .huntRoot,
    ).toBe("/x/targets");
    expect(
      loadSettingsSync(["configDir", "huntRoot"], {
        environment: { BIT_CONFIG_DIR: "/x", HUNT_ROOT: "/y" },
        released: true,
      }),
    ).toEqual({ configDir: "/x", huntRoot: "/y" });
  });

  test("a relative or ~/ path is one folder wherever the reader runs (release review M1)", () => {
    for (const cwd of ["/srv/bit", "/somewhere/else"]) {
      expect(
        loadSettingsSync(
          ["configDir", "huntRoot", "workspaceRoot", "harnessInstances"],
          {
            environment: {
              HOME: "/h",
              BIT_CONFIG_DIR: "/x",
              HUNT_ROOT: "targets-elsewhere",
              WORKSPACE_ROOT: "~/work",
              HARNESS_INSTANCES: "./instances.json",
            },
            cwd,
            released: true,
          },
        ),
      ).toEqual({
        configDir: "/x",
        huntRoot: "/x/targets-elsewhere",
        workspaceRoot: "/h/work",
        harnessInstances: "/x/instances.json",
      });
    }
    // BIT_CONFIG_DIR names the folder bit.env is in: against the working directory, or ~.
    expect(
      loadSettingsSync(["configDir", "huntRoot"], {
        environment: { BIT_CONFIG_DIR: "cfg/", HUNT_ROOT: "~", HOME: "/h" },
        cwd: "/srv/bit",
      }),
    ).toEqual({ configDir: "/srv/bit/cfg", huntRoot: "/h" });
    expect(
      loadSettingsSync(["configDir"], {
        environment: { BIT_CONFIG_DIR: "~/.bit-test", HOME: "/h" },
      }).configDir,
    ).toBe("/h/.bit-test");
    // An absolute one is itself, normalised.
    expect(
      loadSettingsSync(["huntRoot"], {
        environment: { BIT_CONFIG_DIR: "/x", HUNT_ROOT: "/y/./z/" },
      }).huntRoot,
    ).toBe("/y/z");
  });

  test("a leading ~ with no HOME is refused, naming the variable", () => {
    const r = Effect.runSync(
      Effect.result(
        loadSettings(["huntRoot"], {
          environment: { BIT_CONFIG_DIR: "/x", HUNT_ROOT: "~/t" },
        }),
      ),
    );
    if (r._tag === "Success") throw new Error("loaded, but should not have");
    expect(r.failure.message).toContain(
      "HUNT_ROOT='~/t': expected a path; a leading ~ needs HOME to be set.",
    );
  });

  test("a source run with BIT_CONFIG_DIR set loads", () => {
    expect(
      loadSettingsSync(["configDir", "huntRoot"], {
        environment: { BIT_CONFIG_DIR: " /x " },
        released: false,
      }),
    ).toEqual({ configDir: "/x", huntRoot: "/x/targets" });
  });

  test("an entry list without configDir or huntRoot never asks for BIT_CONFIG_DIR", () => {
    expect(
      loadSettingsSync(["port"], { environment: {}, released: false }),
    ).toEqual({ port: 9292 });
  });

  test("a set HUNT_ROOT asked for alone does not need BIT_CONFIG_DIR", () => {
    expect(
      loadSettingsSync(["huntRoot"], { environment: { HUNT_ROOT: "/y" } }),
    ).toEqual({ huntRoot: "/y" });
  });

  test("a malformed BIT_CONFIG_DIR is one problem, and beside another it says both", () => {
    const error = refusal({ BIT_CONFIG_DIR: "  " });
    expect(error.problems.map((p) => p.name)).toEqual(["BIT_CONFIG_DIR"]);
    const r = Effect.runSync(
      Effect.result(
        loadSettings(ALL_KEYS, { environment: { PORT: "x" }, released: false }),
      ),
    );
    if (r._tag === "Success") throw new Error("loaded, but should not have");
    expect(r.failure.message).toStartWith(
      "bit did not start: an environment variable is malformed and one is not set.",
    );
  });
});

describe("a set variable is read as its type", () => {
  test("each type", () => {
    const settings = load({
      BIT_SERVER_URL: "http://10.0.0.2:4000",
      HUNT_ROOT: " /data/fleet ",
      WORKSPACE_ROOT: "/data/work",
      PORT: "3100",
      HARNESS: "claude-code, 0,claude-code",
      RECONCILE_ON_START: "0",
      CONTINUATION: "on",
      CONTINUE_ON_START: "off",
      PLANNER_ROUND_BUDGET: "12",
      GOAL_BRIEFING_MAX_CHARS: "1000",
      UPLOAD_MAX_BYTES: "1",
      UPLOAD_MAX_FILES: "2",
      UPLOAD_MAX_IMAGE_BYTES: "3",
      UPLOAD_MAX_TOTAL_BYTES: "4",
    });
    expect(settings.serverUrl).toBe("http://10.0.0.2:4000");
    expect(settings.huntRoot).toBe("/data/fleet");
    expect(settings.workspaceRoot).toBe("/data/work");
    expect(settings.port).toBe(3100);
    expect(settings.harness).toEqual(["claude-code", "0"]);
    expect(settings.reconcileOnStart).toBe(false);
    expect(settings.continuation).toBe("on");
    expect(settings.continueOnStart).toBe(false);
    expect(settings.plannerRoundBudget).toBe(12);
    expect(settings.goalBriefingMaxChars).toBe(1000);
    expect(settings.uploadMaxBytes).toBe(1);
    expect(settings.uploadMaxFiles).toBe(2);
    expect(settings.uploadMaxImageBytes).toBe(3);
    expect(settings.uploadMaxTotalBytes).toBe(4);
  });

  test("the continuation tri-state reads both spellings of each side", () => {
    expect(load({ CONTINUATION: "1" }).continuation).toBe("on");
    expect(load({ CONTINUATION: "0" }).continuation).toBe("off");
    expect(load({ CONTINUATION: "off" }).continuation).toBe("off");
  });

  test("HARNESS=0 is a choice, and so is one driver", () => {
    expect(load({ HARNESS: "0" }).harness).toEqual(["0"]);
    expect(load({ HARNESS: "claude-code" }).harness).toEqual(["claude-code"]);
  });

  test("only the entries asked for are read", () => {
    const settings = loadSettingsSync(["port", "serverUrl"], {
      environment: { PORT: "3200", GOAL_BRIEFING_MAX_CHARS: "abc" },
    });
    // A malformed variable the caller did not ask about is not the caller's problem.
    expect(settings).toEqual({ port: 3200, serverUrl: undefined });
  });
});

describe("BIT_HOST: where the server listens (round lan)", () => {
  test("unset, nothing is exposed: the server falls back to loopback", () => {
    expect(load({}).host).toBeUndefined();
    expect(load({ BIT_HOST: "" }).host).toBeUndefined();
  });

  test("zsh's HOST is never read as the listener's address", () => {
    // zsh sets HOST to the machine's name in every shell; read here, a dev run would
    // listen on the network (or refuse to start, a name not being an address).
    expect(load({ HOST: "0.0.0.0" }).host).toBeUndefined();
    expect(load({ HOST: "tablet-desk" }).host).toBeUndefined();
  });

  test("IPv4 and IPv6 addresses, every interface included, trimmed", () => {
    expect(load({ BIT_HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
    expect(load({ BIT_HOST: " 192.168.1.20 " }).host).toBe("192.168.1.20");
    expect(load({ BIT_HOST: "::" }).host).toBe("::");
    expect(load({ BIT_HOST: "fe80::1" }).host).toBe("fe80::1");
  });

  test("a name or anything else that is not an IP address is refused, with what was expected", () => {
    for (const value of [
      "localhost",
      "my-laptop.lan",
      "192.168.1",
      "0.0.0.0:9292",
      "*",
    ]) {
      const error = refusal({ BIT_HOST: value });
      expect(
        error.problems.map((problem) => problem.name),
        value,
      ).toEqual(["BIT_HOST"]);
      expect(error.message).toContain(
        `BIT_HOST='${value}': expected an IP address to listen on, such as 0.0.0.0 (every interface) or 192.168.1.20; not a host name.`,
      );
    }
  });
});

describe("a malformed variable stops startup", () => {
  test("the sentence names the variable, the value and what was expected", () => {
    const error = refusal({ GOAL_BRIEFING_MAX_CHARS: "abc" });
    expect(error._tag).toBe("EnvironmentError");
    expect(error.problems).toEqual([
      {
        name: "GOAL_BRIEFING_MAX_CHARS",
        value: "abc",
        expected: "a positive whole number",
        fallback: "320000",
      },
    ]);
    expect(error.message).toBe(
      [
        "bit did not start: an environment variable is malformed.",
        "  GOAL_BRIEFING_MAX_CHARS='abc': expected a positive whole number. Fix the value, or unset it for the default (320000).",
      ].join("\n"),
    );
  });

  test("each type refuses what is not it", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["PORT", "http"],
      ["PORT", "0"],
      ["PORT", "70000"],
      ["PLANNER_ROUND_BUDGET", "0"],
      ["PLANNER_ROUND_BUDGET", "-3"],
      ["PLANNER_ROUND_BUDGET", "2.5"],
      ["UPLOAD_MAX_BYTES", "10MiB"],
      ["RECONCILE_ON_START", "maybe"],
      ["CONTINUE_ON_START", "2"],
      ["CONTINUATION", "yes please"],
      ["HARNESS", "opencod"],
      ["HUNT_ROOT", "   "],
    ];
    for (const [name, value] of cases) {
      const error = refusal({ [name]: value });
      expect(
        error.problems.map((problem) => problem.name),
        `${name}=${value}`,
      ).toEqual([name]);
      expect(error.message).toContain(`${name}='${value}'`);
    }
  });

  test("HARNESS is not read while HARNESS_INSTANCES is set, so a bad one stops nothing (P1 review, L4)", () => {
    const environment = {
      HARNESS: "opencod",
      HARNESS_INSTANCES: "/etc/bit/instances.json",
    };
    const settings = load(environment);
    expect(settings.harness).toBeUndefined();
    expect(settings.harnessInstances).toBe("/etc/bit/instances.json");
    expect(ignoredSettings(ALL_KEYS, { environment })).toEqual([
      { name: "HARNESS", value: "opencod", because: "HARNESS_INSTANCES" },
    ]);
    // A good one is not read either: the file names the instances.
    expect(
      load({ ...environment, HARNESS: "claude-code" }).harness,
    ).toBeUndefined();
    // Without the file it is read, and refused, as before.
    expect(
      refusal({ HARNESS: "opencod", HARNESS_INSTANCES: "" }).message,
    ).toContain("HARNESS='opencod'");
    expect(
      ignoredSettings(ALL_KEYS, { environment: { HARNESS: "0" } }),
    ).toEqual([]);
    // An empty HARNESS is unset, so the startup line does not call it ignored (P2 review).
    expect(
      ignoredSettings(ALL_KEYS, {
        environment: { HARNESS: "", HARNESS_INSTANCES: "/etc/bit/i.json" },
      }),
    ).toEqual([]);
  });

  test("CONTINUATION that is neither on nor off is a refusal, not a skipped pass", () => {
    expect(refusal({ CONTINUATION: "sometimes" }).message).toContain(
      "CONTINUATION='sometimes': expected on/1 or off/0.",
    );
  });

  test("a list names the entries that are not choices", () => {
    expect(refusal({ HARNESS: "claude-code,claude-cod" }).message).toContain(
      "HARNESS='claude-code,claude-cod': expected a comma-separated list of claude-code, 0 ('claude-cod' is not). Fix the value, or unset it to allow every harness.",
    );
  });

  test("a driver this build no longer has is refused by name, not dropped", () => {
    // OpenCode was removed (goal port C1). A deployment still naming it stops at startup
    // with the sentence, rather than quietly running on whatever is left.
    expect(refusal({ HARNESS: "opencode" }).message).toContain(
      "HARNESS='opencode': expected a comma-separated list of claude-code, 0 ('opencode' is not).",
    );
    // …and told it was removed and what to configure instead (goal port W1, C1 review nit).
    expect(refusal({ HARNESS: "opencode,claude-code" }).message).toContain(
      "('opencode' is not). OpenCode was removed from bit: name claude-code here, or configure Pi through HARNESS_INSTANCES; what ran on OpenCode stays readable. Fix the value",
    );
    // A typo is not called removed.
    expect(refusal({ HARNESS: "claude-cod" }).message).not.toContain("removed");
  });

  test("every malformed variable is reported at once", () => {
    const error = refusal({
      PORT: "x",
      UPLOAD_MAX_FILES: "many",
      PLANNER_ROUND_BUDGET: "7",
    });
    expect(error.problems.map((problem) => problem.name)).toEqual([
      "PORT",
      "UPLOAD_MAX_FILES",
    ]);
    expect(error.message).toStartWith(
      "bit did not start: 2 environment variables are malformed.",
    );
  });
});

describe("a secret is read once and deleted", () => {
  test("from the environment it was read from, and only once", () => {
    // The removal is the whole point: the server spawns an agent that runs model-chosen
    // shell commands, a child inherits what is in its parent's environment at spawn time,
    // and `env` is a command. Nothing downstream should be able to find it.
    const environment: Record<string, string | undefined> = {
      BIT_PASSWORD: "set-by-the-operator",
      PORT: "3000",
    };
    expect(load(environment).password).toBe("set-by-the-operator");
    expect("BIT_PASSWORD" in environment).toBe(false);
    // The other variables stay: only a secret is taken.
    expect(environment["PORT"]).toBe("3000");
    // Idempotent, and an unset variable is indistinguishable from an already-taken one.
    expect(load(environment).password).toBeUndefined();
  });

  test("an empty value is not a password, and is deleted all the same", () => {
    // An empty password would be one that opens everything.
    const environment: Record<string, string | undefined> = {
      BIT_PASSWORD: "",
    };
    expect(load(environment).password).toBeUndefined();
    expect("BIT_PASSWORD" in environment).toBe(false);
  });

  test("even when loading refuses, and the refusal never shows it", () => {
    const environment: Record<string, string | undefined> = {
      BIT_PASSWORD: "set-by-the-operator",
      PORT: "nope",
    };
    const error = refusal(environment);
    expect("BIT_PASSWORD" in environment).toBe(false);
    expect(error.message).not.toContain("set-by-the-operator");
  });

  test("from process.env itself, which is what a spawned child inherits", () => {
    const previous = process.env["BIT_PASSWORD"];
    try {
      process.env["BIT_PASSWORD"] = "from-the-real-environment";
      const settings = loadSettingsSync(["password"]);
      expect(settings.password).toBe("from-the-real-environment");
      expect(process.env["BIT_PASSWORD"]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env["BIT_PASSWORD"];
      else process.env["BIT_PASSWORD"] = previous;
    }
  });

  test("an entry not asked for is left where it is", () => {
    const environment: Record<string, string | undefined> = {
      BIT_PASSWORD: "kept",
    };
    loadSettingsSync(["port"], { environment });
    expect(environment["BIT_PASSWORD"]).toBe("kept");
  });
});

describe("BIT_ERROR_DSN and BIT_ERROR_ENVIRONMENT (release design §6)", () => {
  const DSN = "https://0123abcd@errors.example.test/7";

  test("a DSN is read, then deleted from the environment it was read from", () => {
    const environment: Record<string, string | undefined> = {
      BIT_ERROR_DSN: ` ${DSN} `,
      PORT: "3000",
    };
    expect(load(environment).errorDsn).toBe(DSN);
    expect("BIT_ERROR_DSN" in environment).toBe(false);
    expect(environment["PORT"]).toBe("3000");
  });

  test("a DSN with no key or no project id stops startup, naming the variable and never the value", () => {
    for (const malformed of [
      "https://errors.example.test/7",
      "https://0123abcd@errors.example.test/",
      "https://0123abcd@errors.example.test/project",
      "ftp://0123abcd@errors.example.test/7",
      "not a url at all, key secret-part",
    ]) {
      const environment: Record<string, string | undefined> = {
        BIT_ERROR_DSN: malformed,
      };
      const error = refusal(environment);
      expect(error.problems.map((problem) => problem.name)).toEqual([
        "BIT_ERROR_DSN",
      ]);
      expect(error.message).toContain("BIT_ERROR_DSN=(secret, not shown)");
      expect(error.message).toContain("a DSN with a key and a project id");
      expect(error.message).not.toContain(malformed);
      expect("BIT_ERROR_DSN" in environment).toBe(false);
    }
  });

  test("the environment is release in a released build and development from source, unless set", () => {
    const released = loadSettingsSync(["errorEnvironment"], {
      environment: {},
      released: true,
    });
    expect(released.errorEnvironment).toBe("release");
    const source = loadSettingsSync(["errorEnvironment"], { environment: {} });
    expect(source.errorEnvironment).toBe("development");
    const set = loadSettingsSync(["errorEnvironment"], {
      environment: { BIT_ERROR_ENVIRONMENT: "test" },
      released: true,
    });
    expect(set.errorEnvironment).toBe("test");
  });
});

describe("what the deletion does and does not reach (Bun 1.4.3, measured)", () => {
  test("a child spawned with an explicit env, or by node:child_process, does not see it; Bun's default spawn does", () => {
    // The script runs in a Bun of its own, started with the variable in its *initial*
    // environment the way the server is started with `BIT_PASSWORD`, then deletes it and
    // spawns three ways. If a Bun release makes the default spawn honour the deletion, the
    // last expectation fails and the caveat on the catalogue's `BIT_PASSWORD` entry (and the
    // explicit-env rule `mainEnvironment.test.ts` enforces) can be revisited.
    const directory = mkdtempSync(join(tmpdir(), "bit-env-spawn-"));
    const script = join(directory, "probe.ts");
    writeFileSync(
      script,
      [
        'import { spawnSync } from "node:child_process";',
        'delete process.env["BIT_ENV_PROBE"];',
        'const show = ["sh", "-c", "echo [$BIT_ENV_PROBE]"] as const;',
        "const out = (bytes: { toString(): string }) => bytes.toString().trim();",
        "console.log(JSON.stringify({",
        "  explicit: out(Bun.spawnSync([...show], { env: process.env }).stdout),",
        "  node: out(spawnSync(show[0], show.slice(1)).stdout),",
        "  bunDefault: out(Bun.spawnSync([...show]).stdout),",
        "}));",
      ].join("\n"),
    );
    const run = Bun.spawnSync([process.execPath, script], {
      env: { ...process.env, BIT_ENV_PROBE: "planted" },
    });
    rmSync(directory, { recursive: true, force: true });
    const seen = JSON.parse(run.stdout.toString()) as Record<string, string>;
    expect(seen["explicit"]).toBe("[]");
    expect(seen["node"]).toBe("[]");
    expect(seen["bunDefault"]).toBe("[planted]");
  });
});
