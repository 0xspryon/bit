/**
 * The source-run guards where they take effect: `main.ts` itself, run from source as a
 * child process (release review L8, L9).
 *
 * The loader's refusal of an unset `BIT_CONFIG_DIR` is tested in `@bit/env`, but only the
 * entrypoint decides whether it is a release (`released: RELEASE_VERSION !== undefined`);
 * a refactor that passed `true` there would let every source run default to `~/.bit` with
 * the loader's tests still green. So this runs the real `main.ts` with a throwaway `HOME`
 * and no `BIT_CONFIG_DIR`, and holds that it refuses and creates nothing in that home.
 *
 * Each child gets a free port and no harness, so a guard that failed would leave a server
 * that binds nothing real; it is killed after a deadline either way.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "main.ts");
const SCOPE_FIXTURE = join(import.meta.dir, "fixture", "scopeFixture.ts");

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-main-guards-"));
  directories.push(directory);
  return directory;
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });

/** Runs `main.ts` (or another entry) from source with only the given variables; kills it after 30 s. */
const runMain = async (
  environment: Record<string, string>,
  entry: string = MAIN,
): Promise<{ readonly status: number | null; readonly stderr: string }> => {
  const child = Bun.spawn([process.execPath, entry], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      PORT: String(await freePort()),
      HARNESS: "0",
      CONTINUE_ON_START: "0",
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => {
    child.kill("SIGKILL");
  }, 30_000);
  const status = await child.exited;
  clearTimeout(deadline);
  return { status, stderr: await new Response(child.stderr).text() };
};

describe("main.ts from source", () => {
  test("with BIT_CONFIG_DIR unset it refuses, and never falls back to ~/.bit (review L9, mutant 14)", async () => {
    const home = scratch();
    const result = await runMain({ HOME: home });
    expect(result.stderr).toContain(
      "BIT_CONFIG_DIR is not set: expected a folder — bit run from source never falls back to ~/.bit",
    );
    expect(result.status).toBe(1);
    // Bun keeps its own `.bun` cache under HOME; nothing of bit's is there.
    expect(existsSync(join(home, ".bit"))).toBe(false);
  }, 40_000);

  test("a config folder an installed bit owns is refused, and nothing is opened in it (review L8)", async () => {
    const home = scratch();
    const configDir = join(home, "release-folder");
    mkdirSync(configDir, { mode: 0o700 });
    writeFileSync(join(configDir, "version"), "0.0.1\n");
    const result = await runMain({ HOME: home, BIT_CONFIG_DIR: configDir });
    expect(result.stderr).toContain(
      `bit did not start: ${configDir} belongs to an installed bit: it holds ${join(configDir, "version")}, which only a released bit writes, and bit run from source never opens a release's data.`,
    );
    expect(result.status).toBe(1);
    expect(readdirSync(configDir)).toEqual(["version"]);
  }, 40_000);
});

describe("the scope fixture from source (fus review S-L1)", () => {
  test("a config folder an installed bit owns is refused, and nothing is opened in it", async () => {
    const home = scratch();
    const configDir = join(home, "release-folder");
    mkdirSync(configDir, { mode: 0o700 });
    writeFileSync(join(configDir, "version"), "0.0.1\n");
    const result = await runMain(
      { HOME: home, BIT_CONFIG_DIR: configDir },
      SCOPE_FIXTURE,
    );
    expect(result.stderr).toContain(
      `the scope fixture did not run: ${configDir} belongs to an installed bit: it holds ${join(configDir, "version")}`,
    );
    expect(result.status).toBe(1);
    expect(readdirSync(configDir)).toEqual(["version"]);
  }, 40_000);
});
