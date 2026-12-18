/**
 * The surfaces that open sessions read bit's skills through `optionalBitSkills`, which falls
 * back to none when nobody provides them — right for a supervisor in a test, silent in
 * production. So `main.ts`, the one place that provides them, is held to it here (thin
 * briefing D review L3).
 *
 * It reads `main.ts` as text, as `mainEnvironment.test.ts` does: importing it would start a
 * server.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const main = readFileSync(join(import.meta.dir, "..", "main.ts"), "utf8");

describe("main.ts provides bit's skills (thin briefing D review L3)", () => {
  test("the graph that builds the supervisors and conversations provides BitSkills", () => {
    expect(main).toContain(
      "Layer.provideMerge(BitSkills.layer(SKILLS_DIRECTORY))",
    );
  });

  test("boot writes the skills out before anything is served", () => {
    expect(main).toMatch(/^const prepareSkills = /mu);
    // Used once in the boot sequence, not only declared.
    expect(main.split("prepareSkills").length - 1).toBeGreaterThanOrEqual(2);
  });

  test("the skills root is the fleet's skills directory", () => {
    expect(main).toMatch(
      /const SKILLS_DIRECTORY = fleetPaths\(\{\s*configDir: CONFIG_DIR,\s*huntRoot: HUNT_ROOT,\s*\}\)\.skillsDirectory;/u,
    );
  });
});
