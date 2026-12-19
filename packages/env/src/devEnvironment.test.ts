/**
 * The dev routine's folders and port (`scripts/dev.ts`, fus review O1b): filled in where
 * unset, a relative folder taken from the shell's folder, a lone `HUNT_ROOT` read as the
 * one-root layout.
 */
import { describe, expect, test } from "bun:test";

import { DEV_PORT } from "./devPort";
import { devEnvironment } from "./devEnvironment";

const ROOT = "/repo";
const SHELL_DIR = "/home/operator/work";

const resolved = (shell: Record<string, string | undefined>) => {
  const environment = devEnvironment(shell, ROOT, SHELL_DIR);
  return {
    BIT_CONFIG_DIR: environment["BIT_CONFIG_DIR"],
    HUNT_ROOT: environment["HUNT_ROOT"],
    PORT: environment["PORT"],
  };
};

describe("bun run dev's folders and port", () => {
  test("nothing set: the dev data folder in the repository, port 3000", () => {
    expect(resolved({})).toEqual({
      BIT_CONFIG_DIR: "/repo/apps/server/.runtime/hunt",
      HUNT_ROOT: "/repo/apps/server/.runtime/hunt/targets",
      PORT: String(DEV_PORT),
    });
    expect(resolved({ BIT_CONFIG_DIR: "", HUNT_ROOT: "", PORT: "" })).toEqual(
      resolved({}),
    );
  });

  test("a lone HUNT_ROOT is the one-root layout, from the shell's folder", () => {
    expect(resolved({ HUNT_ROOT: "/tmp/uat/hunt" })).toEqual({
      BIT_CONFIG_DIR: "/tmp/uat/hunt",
      HUNT_ROOT: "/tmp/uat/hunt/targets",
      PORT: "3000",
    });
    expect(resolved({ HUNT_ROOT: "uat/hunt" })).toEqual({
      BIT_CONFIG_DIR: "/home/operator/work/uat/hunt",
      HUNT_ROOT: "/home/operator/work/uat/hunt/targets",
      PORT: "3000",
    });
  });

  test("a relative BIT_CONFIG_DIR is the one under the shell's folder, not apps/server's", () => {
    expect(resolved({ BIT_CONFIG_DIR: "throwaway" })).toEqual({
      BIT_CONFIG_DIR: "/home/operator/work/throwaway",
      HUNT_ROOT: "/home/operator/work/throwaway/targets",
      PORT: "3000",
    });
  });

  test("whatever is set wins; a relative HUNT_ROOT beside it is left to the server", () => {
    expect(
      resolved({ BIT_CONFIG_DIR: "/c", HUNT_ROOT: "t", PORT: "3100" }),
    ).toEqual({ BIT_CONFIG_DIR: "/c", HUNT_ROOT: "t", PORT: "3100" });
  });

  test("the rest of the shell passes through, and the shell itself is not changed", () => {
    const shell = { PATH: "/usr/bin", HUNT_ROOT: "/x" };
    const environment = devEnvironment(shell, ROOT, SHELL_DIR);
    expect(environment["PATH"]).toBe("/usr/bin");
    expect(shell).toEqual({ PATH: "/usr/bin", HUNT_ROOT: "/x" });
  });
});
