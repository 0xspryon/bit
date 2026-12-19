/**
 * The one exception to the source-run refusal: a released build uses its own folder (fus
 * review S-L2). The refusal itself is tested where it acts (`mainGuards.test.ts`, the
 * CLI's tests); these hold that the release is let through, both when told so and when it
 * learns it from the stamp the release script defines.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { VERSION_FILE, sourceRunRefusal } from "./release";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});
const releaseFolder = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "bit-release-"));
  directories.push(directory);
  writeFileSync(join(directory, VERSION_FILE), "0.0.1\n");
  return directory;
};

describe("a release's own folder (fus review S-L2)", () => {
  test("a release is let in where a source run is refused", () => {
    const folder = releaseFolder();
    expect(sourceRunRefusal(folder, false)).toContain(
      `${folder} belongs to an installed bit`,
    );
    expect(sourceRunRefusal(folder, true)).toBeUndefined();
  });

  test("stamped with a version, the module lets the folder in by default", async () => {
    const folder = releaseFolder();
    const probe = (stamped: boolean) =>
      Bun.spawn(
        [
          process.execPath,
          ...(stamped
            ? ["--define", '__BIT_RELEASE_VERSION__="9.9.9-test"']
            : []),
          "-e",
          `const { sourceRunRefusal } = await import(${JSON.stringify(join(import.meta.dir, "release.ts"))}); console.log(JSON.stringify(sourceRunRefusal(${JSON.stringify(folder)}) ?? null));`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    const stamped = probe(true);
    const source = probe(false);
    const [stampedOut, sourceOut] = await Promise.all([
      new Response(stamped.stdout).text(),
      new Response(source.stdout).text(),
    ]);
    expect(await stamped.exited).toBe(0);
    expect(await source.exited).toBe(0);
    expect(JSON.parse(stampedOut) as unknown).toBeNull();
    expect(JSON.parse(sourceOut) as unknown).toContain(
      "belongs to an installed bit",
    );
  }, 30_000);
});
