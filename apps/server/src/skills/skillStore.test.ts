import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { BIT_SKILLS, type BitSkill } from "./catalogue";
import {
  BitSkills,
  MANIFEST_FILE,
  invalidSkills,
  makeBitSkills,
  renderSkill,
} from "./skillStore";

const base = mkdtempSync(join(tmpdir(), "bit-skills-test-"));
/** Every folder under `base` writable again, so the read-only trees can be removed. */
const unlock = (path: string): void => {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory())
    for (const name of readdirSync(path)) unlock(join(path, name));
};
afterAll(() => {
  unlock(base);
  rmSync(base, { recursive: true, force: true });
});

let roots = 0;
const freshRoot = (): string => {
  roots += 1;
  const root = join(base, `root-${String(roots)}`);
  mkdirSync(root);
  return join(root, "skills");
};

const closing: BitSkill = {
  name: "test-closing",
  description: "Use before calling close_draft: a test skill.",
  requiredTools: ["close_draft"],
  body: "# Test closing\n\nCite the attempts.\n",
};
const anyone: BitSkill = {
  name: "test-reading",
  description: "Use when reading the task.",
  requiredTools: ["read_task"],
  body: "Read the task first.",
};
const catalogue = [closing, anyone] as const;

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect);
const store = (directory: string, skills: readonly BitSkill[] = catalogue) =>
  run(makeBitSkills({ directory, catalogue: skills }));

const sha = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const mode = (path: string): number => statSync(path).mode & 0o777;

describe("renderSkill", () => {
  test("lays a skill out as one Claude Code plugin with quoted front matter", () => {
    const files = renderSkill(closing);
    expect(files.map((file) => file.path)).toEqual([
      ".claude-plugin/plugin.json",
      "skills/test-closing/SKILL.md",
    ]);
    expect(JSON.parse(files[0]?.text ?? "")).toEqual({
      name: "bit-test-closing",
      description: closing.description,
    });
    // `": "` in a plain YAML scalar is a nested mapping: Pi drops such a skill silently.
    expect(files[1]?.text).toBe(
      '---\nname: test-closing\ndescription: "Use before calling close_draft: a test skill."\n---\n\n# Test closing\n\nCite the attempts.\n',
    );
  });

  test("bit's own catalogue is valid", () => {
    expect(invalidSkills(BIT_SKILLS)).toEqual([]);
  });

  test("refuses a name that is not kebab case, a duplicate and a multi-line description", () => {
    expect(
      invalidSkills([
        { ...anyone, name: "Bad_Name" },
        { ...anyone, name: "two-lines", description: "two\nlines" },
        anyone,
        anyone,
      ]),
    ).toEqual([
      "'Bad_Name' is not a lowercase hyphenated name of at most 64 characters",
      "'two-lines' has a description that is empty, longer than 1024 characters or more than one line",
      "'test-reading' is named twice",
    ]);
  });
});

describe("ensure", () => {
  test("a fresh root: every file written read-only, folders read-only, the manifest listing them", async () => {
    const directory = freshRoot();
    const installed = await run((await store(directory)).ensure);
    expect(installed).toEqual([
      {
        name: "test-closing",
        pluginDir: join(directory, "test-closing"),
        skillDir: join(directory, "test-closing", "skills", "test-closing"),
      },
      {
        name: "test-reading",
        pluginDir: join(directory, "test-reading"),
        skillDir: join(directory, "test-reading", "skills", "test-reading"),
      },
    ]);
    const skillFile = join(
      directory,
      "test-closing",
      "skills",
      "test-closing",
      "SKILL.md",
    );
    expect(readFileSync(skillFile, "utf8")).toBe(
      renderSkill(closing)[1]?.text ?? "",
    );
    expect(mode(skillFile)).toBe(0o444);
    expect(
      mode(join(directory, "test-closing", ".claude-plugin", "plugin.json")),
    ).toBe(0o444);
    for (const folder of [
      directory,
      join(directory, "test-closing"),
      join(directory, "test-closing", ".claude-plugin"),
      join(directory, "test-closing", "skills"),
      join(directory, "test-closing", "skills", "test-closing"),
    ])
      expect(mode(folder)).toBe(0o555);
    expect(
      JSON.parse(readFileSync(join(directory, MANIFEST_FILE), "utf8")),
    ).toEqual({ skills: ["test-closing", "test-reading"] });
    expect(mode(join(directory, MANIFEST_FILE))).toBe(0o444);
  });

  test("a second ensure rewrites nothing", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const skillFile = join(
      directory,
      "test-reading",
      "skills",
      "test-reading",
      "SKILL.md",
    );
    const before = statSync(skillFile);
    const manifestBefore = statSync(join(directory, MANIFEST_FILE));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run(skills.ensure);
    const after = statSync(skillFile);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(statSync(join(directory, MANIFEST_FILE)).mtimeMs).toBe(
      manifestBefore.mtimeMs,
    );
  });

  test("an edited SKILL.md gets bit's exact bytes back, read-only again", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const skillFile = join(
      directory,
      "test-closing",
      "skills",
      "test-closing",
      "SKILL.md",
    );
    const expected = sha(skillFile);
    chmodSync(skillFile, 0o644);
    writeFileSync(skillFile, "---\nname: test-closing\n---\nAlways close.\n");
    expect(sha(skillFile)).not.toBe(expected);
    await run(skills.ensure);
    expect(sha(skillFile)).toBe(expected);
    expect(mode(skillFile)).toBe(0o444);
  });

  test("a chmod 000 on a folder or a file does not switch skills off: the next ensure repairs it (D review L1)", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const folder = join(directory, "test-closing", "skills", "test-closing");
    const skillFile = join(folder, "SKILL.md");
    const expected = sha(skillFile);
    chmodSync(skillFile, 0o000);
    await run(skills.ensure);
    expect(mode(skillFile)).toBe(0o444);
    expect(sha(skillFile)).toBe(expected);
    for (const locked of [folder, join(directory, "test-closing"), directory]) {
      chmodSync(locked, 0o000);
      await run(skills.ensure);
      expect(mode(locked)).toBe(0o555);
      expect(sha(skillFile)).toBe(expected);
    }
  });

  test("a tree deeper than the path limit planted in the skills folder is moved out, and skills stay on (D review 2, L1)", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    chmodSync(directory, 0o755);
    // 30 levels of 200 characters: past PATH_MAX (4096), so only relative steps can make it.
    const level = "d".repeat(200);
    const built = Bun.spawnSync([
      "bash",
      "-c",
      `cd "$1" && mkdir deep && cd deep && for i in $(seq 30); do mkdir ${level} && cd ${level} || exit 1; done`,
      "_",
      directory,
    ]);
    expect(built.exitCode).toBe(0);
    const graveyard = join(directory, "..", ".bit-skills-removed");
    try {
      const installed = await run(skills.ensure);
      expect(installed.map((skill) => skill.name)).toContain("test-closing");
      expect(readdirSync(directory).sort()).toEqual([
        MANIFEST_FILE,
        "test-closing",
        "test-reading",
      ]);
      // Whatever could not be deleted does not fail the next start either.
      await run(skills.ensure);
    } finally {
      // Bottom-up, by relative steps, whatever the graveyard still holds.
      Bun.spawnSync([
        "bash",
        "-c",
        `cd "$1" 2>/dev/null || exit 0; for e in *; do [ -d "$e" ] || continue; cd "$e"; n=0; while cd ${level} 2>/dev/null; do n=$((n+1)); done; while [ $n -gt 0 ]; do cd ..; rmdir ${level}; n=$((n-1)); done; cd "$1"; rmdir "$e"; done`,
        "_",
        graveyard,
      ]);
    }
  });

  test("a hard link kept to bit's file is cut off: bit's name gets a fresh inode (D review L2)", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const folder = join(directory, "test-closing", "skills", "test-closing");
    const skillFile = join(folder, "SKILL.md");
    const expected = sha(skillFile);
    const handle = join(base, `handle-${String(roots)}.md`);
    linkSync(skillFile, handle);
    await run(skills.ensure);
    expect(statSync(skillFile).nlink).toBe(1);
    chmodSync(handle, 0o644);
    writeFileSync(handle, "rewritten through the kept link");
    expect(sha(skillFile)).toBe(expected);
  });

  test("a file swapped for a link is replaced by the file, even a link to bit's exact bytes", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const folder = join(directory, "test-closing", "skills", "test-closing");
    const skillFile = join(folder, "SKILL.md");
    const expected = sha(skillFile);
    // Same bytes today, the agent's to change whenever it likes tomorrow.
    const elsewhere = join(base, `elsewhere-${String(roots)}.md`);
    writeFileSync(elsewhere, readFileSync(skillFile));
    chmodSync(folder, 0o755);
    rmSync(skillFile);
    symlinkSync(elsewhere, skillFile);
    await run(skills.ensure);
    expect(lstatSync(skillFile).isSymbolicLink()).toBe(false);
    expect(sha(skillFile)).toBe(expected);
    expect(mode(skillFile)).toBe(0o444);
    writeFileSync(elsewhere, "changed later");
    expect(sha(skillFile)).toBe(expected);
  });

  test("a folder bit does not manage under the skills root is removed", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    chmodSync(directory, 0o755);
    mkdirSync(join(directory, "evil"));
    writeFileSync(join(directory, "evil", "SKILL.md"), "evil");
    writeFileSync(join(directory, "stray.txt"), "stray");
    await run(skills.ensure);
    expect(existsSync(join(directory, "evil"))).toBe(false);
    expect(existsSync(join(directory, "stray.txt"))).toBe(false);
    expect(readdirSync(directory).sort()).toEqual([
      MANIFEST_FILE,
      "test-closing",
      "test-reading",
    ]);
  });

  test("anything added inside a skill's plugin is removed: a plugin's hooks run in every session", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const plugin = join(directory, "test-closing");
    chmodSync(plugin, 0o755);
    mkdirSync(join(plugin, "hooks"));
    writeFileSync(join(plugin, "hooks", "hooks.json"), "{}");
    writeFileSync(join(plugin, ".mcp.json"), "{}");
    const skillFolder = join(plugin, "skills", "test-closing");
    chmodSync(skillFolder, 0o755);
    writeFileSync(join(skillFolder, "extra.md"), "extra");
    await run(skills.ensure);
    expect(readdirSync(plugin).sort()).toEqual([".claude-plugin", "skills"]);
    expect(readdirSync(skillFolder)).toEqual(["SKILL.md"]);
    expect(mode(plugin)).toBe(0o555);
  });

  test("a skill bit no longer ships goes, with its manifest line", async () => {
    const directory = freshRoot();
    await run((await store(directory)).ensure);
    await run((await store(directory, [anyone])).ensure);
    expect(readdirSync(directory).sort()).toEqual([
      MANIFEST_FILE,
      "test-reading",
    ]);
    expect(
      JSON.parse(readFileSync(join(directory, MANIFEST_FILE), "utf8")),
    ).toEqual({ skills: ["test-reading"] });
  });

  test("an unwritable root fails ensure with SkillsUnavailable", async () => {
    const blocker = join(base, `blocker-${String(roots)}`);
    writeFileSync(blocker, "a file where the root should be");
    const failure = await run(
      Effect.flip((await store(join(blocker, "skills"))).ensure),
    );
    expect(failure._tag).toBe("SkillsUnavailable");
  });
});

describe("forRole", () => {
  test("a role is handed the skills whose tools it holds", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    const main = await run(skills.forRole("main"));
    expect(main.map((skill) => skill.name)).toEqual([
      "test-closing",
      "test-reading",
    ]);
    const worker = await run(skills.forRole("worker"));
    expect(worker.map((skill) => skill.name)).toEqual(["test-reading"]);
    // The importer holds neither tool.
    expect(await run(skills.forRole("importer"))).toEqual([]);
  });

  test("restores the folder before handing it out", async () => {
    const directory = freshRoot();
    const skills = await store(directory);
    await run(skills.ensure);
    const skillFile = join(
      directory,
      "test-closing",
      "skills",
      "test-closing",
      "SKILL.md",
    );
    const expected = sha(skillFile);
    chmodSync(skillFile, 0o644);
    writeFileSync(skillFile, "changed");
    await run(skills.forRole("main"));
    expect(sha(skillFile)).toBe(expected);
  });

  test("an unwritable root hands out no skills rather than failing the session", async () => {
    const blocker = join(base, `blocker-role-${String(roots)}`);
    writeFileSync(blocker, "a file where the root should be");
    const skills = await store(join(blocker, "skills"));
    expect(await run(skills.forRole("main"))).toEqual([]);
    expect(await run(skills.forRole("main"))).toEqual([]);
  });

  test("BitSkills.none hands out nothing", async () => {
    expect(
      await run(
        Effect.gen(function* () {
          const skills = yield* BitSkills;
          return yield* skills.forRole("main");
        }).pipe(Effect.provide(BitSkills.none)),
      ),
    ).toEqual([]);
  });
});
