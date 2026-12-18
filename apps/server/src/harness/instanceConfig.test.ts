/**
 * The instance file: what it accepts, and the one sentence each refusal comes to.
 *
 * Every refusal stops the server at startup, so the claim tested is that the sentence names
 * the file and the field an operator has to fix — not merely that decoding failed.
 */
import { describe, expect, test } from "bun:test";

import {
  decodeInstanceConfig,
  readInstanceConfig,
  MODEL_LABELS_REMOVED,
  REPORTED_AS_REMOVED,
  type FolderCheck,
  type InstanceConfigResult,
} from "./instanceConfig";

const SOURCE = "/etc/bit/instances.json";
const ZAI = "/cc/zai";
const folders: FolderCheck = (path) =>
  path === ZAI ? "folder" : path === "/cc/file" ? "not_folder" : "missing";

const decode = (value: unknown): InstanceConfigResult =>
  decodeInstanceConfig(JSON.stringify(value), SOURCE, folders);

const refusal = (value: unknown): string => {
  const result = decode(value);
  if (result._tag !== "invalid") throw new Error("expected a refusal");
  return result.sentence;
};

const GOOD = {
  instances: [
    { id: "claude-code", driver: "claude-code" },
    {
      id: "cc-zai",
      driver: "claude-code",
      displayName: "Claude Code · z.ai",
      configDir: ZAI,
      provider: "zai",
      models: [
        { id: "opus", label: "GLM-5.3" },
        { id: "sonnet", label: "GLM-5.3 Flash" },
      ],
      defaultModel: "sonnet",
      maxRetries: 1,
    },
    { id: "pi", driver: "pi" },
  ],
};

describe("a good file", () => {
  test("is every instance, in order, with defaults filled in", () => {
    const result = decode(GOOD);
    expect(result._tag).toBe("configured");
    if (result._tag !== "configured") return;
    expect(result.instances.map((each) => String(each.id))).toEqual([
      "claude-code",
      "cc-zai",
      "pi",
    ]);
    const [stock, zai, pi] = result.instances;
    // The stock id reads as the driver's own name, as it did before the file existed.
    expect(stock?.displayName).toBe("Claude Code");
    expect(pi?.displayName).toBe("Pi");
    expect(zai).toEqual({
      driver: "claude-code",
      id: zai?.id as never,
      displayName: "Claude Code · z.ai",
      configDir: ZAI,
      provider: "zai",
      models: [
        { id: "opus", label: "GLM-5.3" },
        { id: "sonnet", label: "GLM-5.3 Flash" },
      ],
      defaultModel: "sonnet",
      maxRetries: 1,
    });
  });

  test("a second Claude Code instance without a name is told apart by its id", () => {
    const result = decode({
      instances: [
        { id: "claude-code", driver: "claude-code" },
        { id: "cc-work", driver: "claude-code", configDir: ZAI },
      ],
    });
    expect(result._tag).toBe("configured");
    if (result._tag !== "configured") return;
    expect(result.instances[1]?.displayName).toBe("Claude Code (cc-work)");
  });

  test("models without a default take the first", () => {
    const result = decode({
      instances: [
        {
          id: "cc",
          driver: "claude-code",
          models: [{ id: "opus" }, { id: "sonnet" }],
        },
      ],
    });
    expect(
      result._tag === "configured" &&
        result.instances[0]?.driver === "claude-code"
        ? result.instances[0].defaultModel
        : undefined,
    ).toBe("opus");
  });
});

describe("no file", () => {
  test("an unset or blank variable is no configuration at all", () => {
    expect(readInstanceConfig(undefined)).toBeUndefined();
    expect(readInstanceConfig("  ")).toBeUndefined();
  });

  test("a file that cannot be read is refused naming it", () => {
    const result = readInstanceConfig("/nowhere/instances.json", () => {
      throw new Error("ENOENT: no such file or directory");
    });
    expect(result?._tag).toBe("invalid");
    expect(result?._tag === "invalid" ? result.sentence : "").toContain(
      "HARNESS_INSTANCES names /nowhere/instances.json, which could not be read: ENOENT",
    );
  });

  test("a file that is not JSON says so", () => {
    const result = decodeInstanceConfig("{ instances: [", SOURCE, folders);
    expect(result._tag === "invalid" ? result.sentence : "").toContain(
      "it is not JSON",
    );
  });
});

describe("each bad field is named", () => {
  const withZai = (patch: Record<string, unknown>) => ({
    instances: [{ ...GOOD.instances[1], ...patch }],
  });

  test.each([
    [{ instances: [] }, "instances: lists no instance"],
    [{}, "instances: Missing key"],
    [{ instances: [], extra: 1 }, "extra: Expected no excess property"],
    [withZai({ id: "z ai" }), "instances[0].id"],
    [withZai({ id: "" }), "instances[0].id"],
    [
      withZai({ configdir: ZAI }),
      "instances[0].configdir: Expected no excess property",
    ],
    [
      withZai({ configDir: "cc/zai" }),
      "instances[0].configDir: 'cc/zai' is not an absolute path",
    ],
    [
      withZai({ configDir: "/cc/none" }),
      "instances[0].configDir: '/cc/none' does not exist",
    ],
    [
      withZai({ configDir: "/cc/file" }),
      "instances[0].configDir: '/cc/file' is not a folder",
    ],
    [
      withZai({ maxRetries: -1 }),
      "instances[0].maxRetries: Expected a value greater than or equal to 0",
    ],
    [withZai({ maxRetries: 1.5 }), "instances[0].maxRetries"],
    [withZai({ models: [] }), "instances[0].models"],
    [withZai({ models: [{ id: "" }] }), "instances[0].models[0].id"],
    [
      withZai({ models: [{ id: "opus", lable: "x" }] }),
      "instances[0].models[0].lable: Expected no excess property",
    ],
    [
      withZai({ models: [{ id: "opus" }, { id: "opus" }] }),
      "instances[0].models[1].id: 'opus' is listed twice",
    ],
    [
      withZai({ defaultModel: "haiku" }),
      "instances[0].defaultModel: 'haiku' is not one of the instance's models (opus, sonnet)",
    ],
    [
      withZai({ driver: "codex" }),
      "instances[0].driver: 'codex' is not a driver this build has",
    ],
    [{ instances: [{ id: "x" }] }, "instances[0].driver: missing"],
    [
      { instances: [{ id: "p", driver: "pi", configDir: ZAI }] },
      "instances[0].configDir: Expected no excess property",
    ],
  ])("%j", (value, expected) => {
    const sentence = refusal(value);
    expect(sentence.startsWith(`HARNESS_INSTANCES names ${SOURCE}`)).toBe(true);
    expect(sentence).toContain(expected);
  });

  test("duplicate ids", () => {
    expect(
      refusal({
        instances: [
          { id: "cc", driver: "claude-code" },
          { id: "cc", driver: "claude-code", displayName: "Other" },
        ],
      }),
    ).toContain(
      "instances[1].id: 'cc' is already the id of instances[0]; ids must be unique",
    );
  });

  test("duplicate names, case ignored", () => {
    expect(
      refusal({
        instances: [
          { id: "a", driver: "claude-code", displayName: "Claude" },
          { id: "b", driver: "claude-code", displayName: "claude" },
        ],
      }),
    ).toContain(
      "instances[1].displayName: 'claude' is already the name of instances[0]",
    );
  });

  test("an OpenCode entry left in the file stops startup by name: the driver was removed (goal port C1)", () => {
    // Refused rather than skipped: silently dropping an instance the operator listed would
    // move every run that named it onto whichever instance is first.
    expect(
      refusal({
        instances: [
          { id: "claude-code", driver: "claude-code" },
          { id: "opencode", driver: "opencode" },
        ],
      }),
    ).toContain(
      "instances[1].driver: 'opencode' is not a driver this build has (it has claude-code, pi). OpenCode was removed from bit; configure a Claude Code instance (driver 'claude-code') or Pi (driver 'pi') instead.",
    );
    // Only OpenCode is said to be removed: a typo is just not a driver.
    expect(
      refusal({ instances: [{ id: "x", driver: "claude-cod" }] }),
    ).not.toContain("removed");
  });
});

describe("a Pi instance", () => {
  test("is read with its agent folder, binary and labelled models, the first model the default", () => {
    const result = decode({
      instances: [
        {
          id: "pi-zai",
          driver: "pi",
          agentDir: ZAI,
          binary: "/opt/pi/bin/pi",
          models: [
            { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
            { id: "zai/glm-5.3" },
          ],
          memoryMax: "2G",
        },
        { id: "pi", driver: "pi" },
      ],
    });
    expect(result._tag).toBe("configured");
    if (result._tag !== "configured") return;
    expect(result.instances[0]).toEqual({
      driver: "pi",
      id: "pi-zai" as never,
      displayName: "Pi (pi-zai)",
      binary: "/opt/pi/bin/pi",
      agentDir: ZAI,
      models: [
        { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
        { id: "zai/glm-5.3" },
      ],
      defaultModel: "zai/glm-5.3-flash",
      memoryMax: "2G",
    });
    expect(result.instances[1]).toMatchObject({
      driver: "pi",
      displayName: "Pi",
      models: undefined,
      defaultModel: undefined,
      memoryMax: undefined,
    });
  });

  test("an agent folder that is not there, or relative, is refused", () => {
    expect(
      refusal({ instances: [{ id: "p", driver: "pi", agentDir: "/nope" }] }),
    ).toContain("instances[0].agentDir: '/nope' does not exist");
    expect(
      refusal({ instances: [{ id: "p", driver: "pi", agentDir: "pi" }] }),
    ).toContain("instances[0].agentDir: 'pi' is not an absolute path");
  });

  test("a model not named provider/model, or a reportedAs, is refused", () => {
    expect(
      refusal({
        instances: [{ id: "p", driver: "pi", models: [{ id: "glm-5.3" }] }],
      }),
    ).toContain("instances[0].models[0].id");
    expect(
      refusal({
        instances: [
          {
            id: "p",
            driver: "pi",
            models: [{ id: "zai/glm-5.3", reportedAs: "glm-5.3" }],
          },
        ],
      }),
    ).toContain("reportedAs");
  });

  test("a Claude Code instance takes the same memory limit, in the same spelling", () => {
    const result = decode({
      instances: [
        { id: "claude-code", driver: "claude-code", memoryMax: "2G" },
        { id: "cc-zai", driver: "claude-code", configDir: ZAI },
      ],
    });
    expect(result._tag).toBe("configured");
    if (result._tag !== "configured") return;
    expect(result.instances.map((each) => each.memoryMax)).toEqual([
      "2G",
      undefined,
    ]);
    expect(
      refusal({
        instances: [{ id: "cc", driver: "claude-code", memoryMax: "2GB" }],
      }),
    ).toContain("instances[0].memoryMax");
  });

  test("a memory limit that is not systemd's whole-number spelling is refused", () => {
    for (const memoryMax of ["2GB", "1.5G", "0", "-1G", "lots", "50%"]) {
      expect(
        refusal({ instances: [{ id: "p", driver: "pi", memoryMax }] }),
      ).toContain("instances[0].memoryMax");
    }
    for (const memoryMax of ["512M", "2G", "1073741824"]) {
      const result = decode({
        instances: [{ id: "p", driver: "pi", memoryMax }],
      });
      expect(result._tag).toBe("configured");
    }
  });

  test("a default that is not one of its models is refused", () => {
    expect(
      refusal({
        instances: [
          {
            id: "p",
            driver: "pi",
            models: [{ id: "zai/glm-5.3" }],
            defaultModel: "zai/glm-5.3-flash",
          },
        ],
      }),
    ).toContain("instances[0].defaultModel: 'zai/glm-5.3-flash' is not one of");
  });
});

describe("model labels and spellings are the harness's (fuq, item 7)", () => {
  test("a model that still names `reportedAs` is refused, by its place, saying what replaced it", () => {
    expect(
      refusal({
        instances: [
          {
            id: "cc-zai",
            driver: "claude-code",
            configDir: ZAI,
            models: [
              { id: "opus", label: "GLM-5.3" },
              { id: "sonnet", reportedAs: "glm-5.3-flash" },
            ],
          },
        ],
      }),
    ).toBe(
      `HARNESS_INSTANCES names /etc/bit/instances.json, which is not a usable instance file: instances[0].models[1].reportedAs${REPORTED_AS_REMOVED["claude-code"]}`,
    );
  });

  test("a Pi model that names `reportedAs` is told what Pi does, not what Claude Code's CLI does (fuq review 1, Q1-n4)", () => {
    const said = refusal({
      instances: [
        {
          id: "pi-zai",
          driver: "pi",
          models: [{ id: "zai/glm-5.3-flash", reportedAs: "glm-5.3-flash" }],
        },
      ],
    });
    expect(said).toBe(
      `HARNESS_INSTANCES names /etc/bit/instances.json, which is not a usable instance file: instances[0].models[0].reportedAs${REPORTED_AS_REMOVED.pi}`,
    );
    expect(said).not.toContain("Claude Code");
  });

  test("an OpenCode entry that still names the removed fields is told OpenCode went, first (fuq review 1, Q1-n4)", () => {
    expect(
      refusal({
        instances: [
          {
            id: "oc",
            driver: "opencode",
            modelLabels: { "glm-5.3": "GLM" },
            models: [{ id: "glm-5.3", reportedAs: "glm-5.3" }],
          },
        ],
      }),
    ).toBe(
      "HARNESS_INSTANCES names /etc/bit/instances.json, which is not a usable instance file: instances[0].driver: 'opencode' is not a driver this build has (it has claude-code, pi). OpenCode was removed from bit; configure a Claude Code instance (driver 'claude-code') or Pi (driver 'pi') instead. Attempts, rounds and sessions that ran on it stay readable",
    );
  });

  test("a file that still names `modelLabels` is refused, for either driver, saying what replaced it", () => {
    for (const driver of ["claude-code", "pi"]) {
      expect(
        refusal({
          instances: [
            {
              id: driver,
              driver,
              modelLabels: { "claude-haiku-4-5": "Claude Haiku 4.5" },
            },
          ],
        }),
      ).toBe(
        `HARNESS_INSTANCES names /etc/bit/instances.json, which is not a usable instance file: instances[0].modelLabels${MODEL_LABELS_REMOVED}`,
      );
    }
  });
});
