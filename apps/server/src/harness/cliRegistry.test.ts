/**
 * What a stopped model-list probe's cleanup may remove from a CLI config folder's
 * `sessions/` (fur, item 5): only the probe's own registry files, and only once it is gone.
 */
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pidRunning, removeProbeRegistry } from "./cliRegistry";

const PROBE = 4_100_001;
// A moment ago: a key file written now is after it.
const STARTED = Date.now() - 1_000;

/** A config folder whose `sessions/` holds `files` (name → JSON content, or `""` for a key). */
const folder = (files: Record<string, unknown>): string => {
  const dir = mkdtempSync(join(tmpdir(), "bit-cli-registry-"));
  mkdirSync(join(dir, "sessions"));
  for (const [name, body] of Object.entries(files))
    writeFileSync(
      join(dir, "sessions", name),
      body === "" ? "" : JSON.stringify(body),
    );
  return dir;
};

const left = (dir: string) => readdirSync(join(dir, "sessions")).sort();

const own = (over: Record<string, unknown> = {}) => ({
  pid: PROBE,
  startedAt: STARTED + 50,
  entrypoint: "sdk-ts",
  ...over,
});

describe("a stopped probe's registry files", () => {
  test("are removed once its pid is gone: its .json and its .key, nothing else", () => {
    const dir = folder({
      [`${String(PROBE)}.json`]: own(),
      [`${String(PROBE)}.ab12.key`]: "",
      // Another CLI's, named by another pid: never looked at.
      "4100002.json": own({ pid: 4_100_002 }),
      "4100002.cd34.key": "",
      // A name that only starts with the probe's digits.
      [`${String(PROBE)}0.json`]: own({ pid: PROBE * 10 }),
    });
    const removed = removeProbeRegistry({
      configDir: dir,
      pid: PROBE,
      startedAt: STARTED,
      running: () => false,
    });
    expect([...removed].sort()).toEqual([
      `${String(PROBE)}.ab12.key`,
      `${String(PROBE)}.json`,
    ]);
    expect(left(dir)).toEqual(
      ["4100002.cd34.key", "4100002.json", `${String(PROBE)}0.json`].sort(),
    );
  });

  test("a .key that only starts with the probe's digits is another CLI's: pid 123 never takes 1234.<hex>.key (fur review R1-L2)", () => {
    const dir = folder({
      "123.json": own({ pid: 123 }),
      "123.aa.key": "",
      // A live CLI with pid 1234, its key written just now.
      "1234.json": own({ pid: 1234 }),
      "1234.0f1e2d3c.key": "",
      "12345.bb.key": "",
    });
    const removed = removeProbeRegistry({
      configDir: dir,
      pid: 123,
      startedAt: STARTED,
      running: () => false,
    });
    expect([...removed].sort()).toEqual(["123.aa.key", "123.json"]);
    expect(left(dir)).toEqual(
      ["12345.bb.key", "1234.0f1e2d3c.key", "1234.json"].sort(),
    );
  });

  test("stay while the pid runs: a reused pid's files may be a new process's", () => {
    const dir = folder({
      [`${String(PROBE)}.json`]: own(),
      [`${String(PROBE)}.ab12.key`]: "",
    });
    expect(
      removeProbeRegistry({
        configDir: dir,
        pid: PROBE,
        startedAt: STARTED,
        running: (pid) => pid === PROBE,
      }),
    ).toEqual([]);
    expect(left(dir)).toHaveLength(2);
  });

  test("a .json that names another pid, or says it started before the probe did, stays", () => {
    const dir = folder({ [`${String(PROBE)}.json`]: own({ pid: 7 }) });
    const older = folder({
      [`${String(PROBE)}.json`]: own({ startedAt: STARTED - 60_000 }),
    });
    const unreadable = mkdtempSync(join(tmpdir(), "bit-cli-registry-"));
    mkdirSync(join(unreadable, "sessions"));
    writeFileSync(join(unreadable, "sessions", `${String(PROBE)}.json`), "{");
    for (const each of [dir, older, unreadable]) {
      expect(
        removeProbeRegistry({
          configDir: each,
          pid: PROBE,
          startedAt: STARTED,
          running: () => false,
        }),
      ).toEqual([]);
      expect(left(each)).toEqual([`${String(PROBE)}.json`]);
    }
  });

  test("a .key last written before the probe started stays", () => {
    const dir = folder({ [`${String(PROBE)}.ab12.key`]: "" });
    const then = new Date(Date.now() - 3_600_000);
    utimesSync(join(dir, "sessions", `${String(PROBE)}.ab12.key`), then, then);
    expect(
      removeProbeRegistry({
        configDir: dir,
        pid: PROBE,
        startedAt: Date.now(),
        running: () => false,
      }),
    ).toEqual([]);
    expect(left(dir)).toEqual([`${String(PROBE)}.ab12.key`]);
  });

  test("a folder with no sessions/ is nothing to do", () => {
    const dir = mkdtempSync(join(tmpdir(), "bit-cli-registry-"));
    expect(
      removeProbeRegistry({
        configDir: dir,
        pid: PROBE,
        startedAt: STARTED,
        running: () => false,
      }),
    ).toEqual([]);
  });

  test("the real check knows this process runs and a pid nothing holds does not", () => {
    expect(pidRunning(process.pid)).toBe(true);
    expect(pidRunning(4_194_301)).toBe(false);
  });
});
