/**
 * bit's skills on disk (thin briefing D6): one global copy under `<root>/skills/`, made to
 * match the running build's {@link BIT_SKILLS} before every session start.
 *
 * ```
 * <root>/skills/                          0555, bit's own: nothing else may live here
 *   .bit-skills.json                      0444, the names bit manages
 *   <name>/                               one Claude Code plugin per skill, 0555
 *     .claude-plugin/plugin.json          {"name":"bit-<name>","description":…}
 *     skills/<name>/SKILL.md              front matter (name, description) + body
 * ```
 *
 * Claude Code is handed `<name>/` as a local plugin and lists the skill as
 * `bit-<name>:<name>`; Pi is handed `<name>/skills/<name>/` as a `--skill` path. Both were
 * measured on this layout (`spike/skillsProbe.ts`, `bit_evidence/thin-briefing-skills-probe/`):
 * each lists the skill, loads its body only when the agent opens it, and keeps the operator's
 * own skills.
 *
 * **Why every session start re-checks the bytes, and why the check is strict.** Planners,
 * goal agents and workers all run with full permissions on their harness, so any of them can
 * write here. A Claude Code plugin is more than its skill: a `hooks/hooks.json` dropped into
 * one runs in every later session handed that plugin (measured: a `SessionStart` hook ran),
 * and `agents/` or `commands/` would load too. So `ensure` keeps exactly the files bit
 * renders — same bytes (sha256), regular files, read-only — and removes **everything else**
 * under `<root>/skills/`: an unknown folder, a stray file, an extra entry inside a skill, a
 * link where a file should be, a second hard link to one of bit's files. A change made while a
 * session runs lives until the next start. That window is wider than launch: the plugin
 * manifest and hooks are read when the harness starts, but a skill's body only when the agent
 * opens it (measured on Pi), so a body rewritten mid-session is what a later open reads.
 * Accepted: every agent already runs as the operator's user with full permissions; closing it
 * would need the folder out of their reach, e.g. another Unix user (thin briefing D review L2).
 *
 * **Never per target and never inside an agent's working folder** (D6), so no harness reads a
 * worker-writable copy as its own, and refreshing it is not tied to migrations: the bytes are
 * the running build's, whatever the database says.
 *
 * **Guidance, not authority.** A session is never refused for want of a skill:
 * {@link BitSkills.forRole} answers `[]` when the folder cannot be made right, and logs it.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";

import type { PromptRole } from "@bit/contracts";
import { ROLE_TOOLS } from "@bit/prompts";
import { Context, Data, Effect, Layer, Option, Semaphore } from "effect";

import { BIT_SKILLS, type BitSkill } from "./catalogue";

/** The list of skills bit manages, beside them. */
export const MANIFEST_FILE = ".bit-skills.json";

const FILE_MODE = 0o444;
const FOLDER_MODE = 0o555;
/** What bit gives itself for a moment to change a read-only folder. */
const WRITABLE_FOLDER_MODE = 0o755;

/** One skill as the harnesses are handed it. */
export interface InstalledSkill {
  readonly name: string;
  /** The Claude Code plugin folder: `<root>/skills/<name>`. */
  readonly pluginDir: string;
  /** The Pi `--skill` folder, holding `SKILL.md`: `<pluginDir>/skills/<name>`. */
  readonly skillDir: string;
}

/** Why the skills folder could not be made to match the build. */
export class SkillsUnavailable extends Data.TaggedError("SkillsUnavailable")<{
  readonly message: string;
}> {}

/** One rendered file, relative to the skill's plugin folder. */
export interface RenderedFile {
  readonly path: string;
  readonly text: string;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** What is wrong with a catalogue, one sentence per problem; `[]` when nothing is. */
export const invalidSkills = (skills: readonly BitSkill[]): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    if (!NAME.test(skill.name) || skill.name.length > 64)
      problems.push(
        `'${skill.name}' is not a lowercase hyphenated name of at most 64 characters`,
      );
    if (
      skill.description.trim() === "" ||
      skill.description.length > 1024 ||
      /[\r\n]/.test(skill.description)
    )
      problems.push(
        `'${skill.name}' has a description that is empty, longer than 1024 characters or more than one line`,
      );
    if (skill.requiredTools.length === 0)
      problems.push(`'${skill.name}' names no tool it is for`);
    if (seen.has(skill.name)) problems.push(`'${skill.name}' is named twice`);
    seen.add(skill.name);
  }
  return problems;
};

/**
 * A skill's two files. The front matter's values are written as JSON strings, which YAML reads
 * as double-quoted scalars: a description holding `": "` written plain is a nested mapping, and
 * Pi drops a skill whose front matter does not parse without saying so (measured, Task 7).
 */
export const renderSkill = (skill: BitSkill): readonly RenderedFile[] => [
  {
    path: ".claude-plugin/plugin.json",
    text: `${JSON.stringify(
      { name: `bit-${skill.name}`, description: skill.description },
      null,
      2,
    )}\n`,
  },
  {
    path: `skills/${skill.name}/SKILL.md`,
    text: `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body.endsWith("\n") ? skill.body : `${skill.body}\n`}`,
  },
];

/** Whether a role holds every tool a skill is for. */
const heldBy = (skill: BitSkill, role: PromptRole): boolean => {
  const tools: readonly string[] = ROLE_TOOLS[role];
  return skill.requiredTools.every((tool) => tools.includes(tool));
};

export class BitSkills extends Context.Service<
  BitSkills,
  {
    /**
     * Makes `<root>/skills/` match the build (see the module header) and answers every skill
     * in it, in catalogue order. Run at boot and inside {@link forRole}.
     */
    readonly ensure: Effect.Effect<
      readonly InstalledSkill[],
      SkillsUnavailable
    >;
    /**
     * The skills a session of `role` is handed: those whose tools the role holds, after
     * {@link ensure}. `[]`, logged once, when the folder cannot be made right.
     */
    readonly forRole: (
      role: PromptRole,
    ) => Effect.Effect<readonly InstalledSkill[]>;
  }
>()("bit/skills/BitSkills") {
  /** bit's skills, kept under `directory` (`FleetPaths.skillsDirectory`). */
  static readonly layer = (directory: string): Layer.Layer<BitSkills> =>
    Layer.effect(BitSkills, makeBitSkills({ directory }));
  /** No skills: what a surface gets where none is configured. */
  static readonly none: Layer.Layer<BitSkills> = Layer.succeed(
    BitSkills,
    BitSkills.of({
      ensure: Effect.succeed([]),
      forRole: () => Effect.succeed([]),
    }),
  );
}

/**
 * The process's skills where they are provided, else none: how a surface that opens sessions
 * reads them at construction, so a supervisor in a test needs nobody to provide them (the
 * `WorkerActivity` pattern). `main.ts` provides them to every surface that opens a session.
 */
export const optionalBitSkills: Effect.Effect<BitSkills["Service"]> =
  Effect.map(
    Effect.serviceOption(BitSkills),
    Option.getOrElse(() =>
      BitSkills.of({
        ensure: Effect.succeed([]),
        forRole: () => Effect.succeed([]),
      }),
    ),
  );

/** The sha256 of some bytes, hex. */
const sha256 = (bytes: string | Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** `path`'s own entry, not through a link; `undefined` when nothing is there. */
const entryAt = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
};

/** Deletes whatever is at `path`, read-only folders included, without following a link. */
const deleteTree = (path: string): void => {
  const unlock = (at: string): void => {
    const info = entryAt(at);
    if (info === undefined || !info.isDirectory()) return;
    chmodSync(at, WRITABLE_FOLDER_MODE);
    for (const name of readdirSync(at)) unlock(join(at, name));
  };
  unlock(path);
  rmSync(path, { recursive: true, force: true });
};

/**
 * Where removed entries go before they are deleted: beside the skills folder, never in it, so
 * nothing there is ever read as a plugin. Same filesystem, so moving there is one rename.
 */
const graveyardOf = (directory: string): string =>
  join(dirname(directory), ".bit-skills-removed");

/**
 * Takes whatever is at `path` out of the skills folder, then deletes it as far as it can.
 *
 * Moved first because a rename works whatever is inside: a tree deeper than the path limit
 * fails a recursive delete (`ENAMETOOLONG`) on every start, which would otherwise switch
 * skills off for good (D review 2, L1). What cannot be deleted stays in the graveyard,
 * outside every harness's view, and is tried again at the next `ensure`.
 */
const removeEntry = (path: string, graveyard: string): void => {
  mkdirSync(graveyard, { recursive: true, mode: 0o700 });
  const info = entryAt(path);
  // Moving a folder to another parent rewrites its `..`, which needs write on the folder.
  if (info?.isDirectory() === true) chmodSync(path, WRITABLE_FOLDER_MODE);
  const buried = join(graveyard, randomBytes(8).toString("hex"));
  renameSync(path, buried);
  try {
    deleteTree(buried);
  } catch {
    // Out of the skills folder already; the next ensure tries again.
  }
};

/** Deletes what earlier removals could not, best effort: it is outside the skills folder. */
const emptyGraveyard = (graveyard: string): void => {
  if (entryAt(graveyard) === undefined) return;
  for (const name of readdirSync(graveyard)) {
    try {
      deleteTree(join(graveyard, name));
    } catch {
      // Left for the next ensure.
    }
  }
};

/**
 * One folder of the layout, holding exactly `expected` (name → what it is). Every other entry
 * is removed; a folder whose entry is not a real folder is removed and made again.
 */
interface Folder {
  readonly path: string;
  readonly folders: readonly string[];
  readonly files: readonly { readonly name: string; readonly text: string }[];
}

/** The work `ensure` does, synchronously; throws on a filesystem failure. */
const reconcile = (
  directory: string,
  skills: readonly BitSkill[],
): readonly InstalledSkill[] => {
  const graveyard = graveyardOf(directory);
  emptyGraveyard(graveyard);
  const folders: Folder[] = [];
  const manifest = `${JSON.stringify({ skills: skills.map((skill) => skill.name) }, null, 2)}\n`;
  folders.push({
    path: directory,
    folders: skills.map((skill) => skill.name),
    files: [{ name: MANIFEST_FILE, text: manifest }],
  });
  for (const skill of skills) {
    const plugin = join(directory, skill.name);
    const [pluginJson, skillMd] = renderSkill(skill);
    folders.push(
      { path: plugin, folders: [".claude-plugin", "skills"], files: [] },
      {
        path: join(plugin, ".claude-plugin"),
        folders: [],
        files: [{ name: "plugin.json", text: pluginJson?.text ?? "" }],
      },
      { path: join(plugin, "skills"), folders: [skill.name], files: [] },
      {
        path: join(plugin, "skills", skill.name),
        folders: [],
        files: [{ name: "SKILL.md", text: skillMd?.text ?? "" }],
      },
    );
  }

  // Top-down, so a folder exists before its contents are checked.
  for (const folder of folders) {
    const self = entryAt(folder.path);
    if (self !== undefined && !self.isDirectory())
      removeEntry(folder.path, graveyard);
    if (self === undefined || !self.isDirectory())
      mkdirSync(folder.path, { recursive: true, mode: WRITABLE_FOLDER_MODE });
    let unlocked = false;
    const unlock = (): void => {
      if (unlocked) return;
      chmodSync(folder.path, WRITABLE_FOLDER_MODE);
      unlocked = true;
    };
    // A folder bit cannot list or enter (an agent's `chmod 000`) is opened first, or one
    // chmod would switch skills off for every later session (thin briefing D review L1).
    const own = entryAt(folder.path);
    if (own !== undefined && (own.mode & 0o500) !== 0o500) unlock();
    const wanted = new Set([
      ...folder.folders,
      ...folder.files.map((file) => file.name),
    ]);
    for (const name of readdirSync(folder.path)) {
      const at = join(folder.path, name);
      const info = entryAt(at);
      const isWantedFolder = folder.folders.includes(name);
      const fits =
        wanted.has(name) &&
        info !== undefined &&
        (isWantedFolder ? info.isDirectory() : info.isFile());
      if (fits) continue;
      unlock();
      removeEntry(at, graveyard);
    }
    for (const file of folder.files) {
      const at = join(folder.path, file.name);
      const info = entryAt(at);
      // A file bit cannot read is rewritten rather than read (D review L1).
      if (
        info?.isFile() === true &&
        (info.mode & 0o400) !== 0 &&
        // A second hard link is a handle an agent keeps to rewrite bit's bytes later; the
        // rename below gives bit's name a fresh inode (D review L2).
        info.nlink === 1 &&
        sha256(readFileSync(at)) === sha256(file.text)
      ) {
        if ((info.mode & 0o777) !== FILE_MODE) chmodSync(at, FILE_MODE);
        continue;
      }
      // Written beside it and renamed over it, so a reader sees the old file or the new one.
      unlock();
      const temporary = join(
        folder.path,
        `.${file.name}.${randomBytes(6).toString("hex")}.tmp`,
      );
      writeFileSync(temporary, file.text, { mode: FILE_MODE });
      chmodSync(temporary, FILE_MODE);
      renameSync(temporary, at);
    }
    for (const name of folder.folders) {
      const at = join(folder.path, name);
      if (entryAt(at) === undefined) {
        unlock();
        mkdirSync(at, { mode: WRITABLE_FOLDER_MODE });
      }
    }
  }
  // Bottom-up, so locking a folder never stops bit from finishing the one inside it.
  for (const folder of [...folders].reverse()) {
    const info = entryAt(folder.path);
    if (info !== undefined && (info.mode & 0o777) !== FOLDER_MODE)
      chmodSync(folder.path, FOLDER_MODE);
  }
  return skills.map((skill) => ({
    name: skill.name,
    pluginDir: join(directory, skill.name),
    skillDir: join(directory, skill.name, "skills", skill.name),
  }));
};

/** bit's skills under `directory`, from `catalogue` (bit's own unless a test says). */
export const makeBitSkills = (input: {
  readonly directory: string;
  readonly catalogue?: readonly BitSkill[] | undefined;
}): Effect.Effect<BitSkills["Service"]> =>
  Effect.gen(function* () {
    const skills = input.catalogue ?? BIT_SKILLS;
    const problems = invalidSkills(skills);
    // One at a time: two sessions starting together would otherwise race on the same files.
    const lock = yield* Semaphore.make(1);
    /** Whether the last failure was logged, so a folder that stays broken logs once. */
    let logged = false;

    const ensure: Effect.Effect<readonly InstalledSkill[], SkillsUnavailable> =
      problems.length > 0
        ? Effect.fail(
            new SkillsUnavailable({
              message: `bit's skill list is invalid: ${problems.join("; ")}`,
            }),
          )
        : Semaphore.withPermit(lock)(
            Effect.try({
              try: () => reconcile(input.directory, skills),
              catch: (cause) =>
                new SkillsUnavailable({
                  message: `bit's skills could not be written to ${input.directory}: ${String(cause)}`,
                }),
            }),
          );

    const forRole = (role: PromptRole) =>
      ensure.pipe(
        Effect.map((installed) =>
          installed.filter((entry) => {
            const skill = skills.find((s) => s.name === entry.name);
            return skill !== undefined && heldBy(skill, role);
          }),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            logged = false;
          }),
        ),
        Effect.catchTag("SkillsUnavailable", (failure) =>
          Effect.gen(function* () {
            if (!logged) {
              logged = true;
              yield* Effect.logWarning(
                "bit's skills are unavailable; sessions start without them",
                { detail: failure.message },
              );
            }
            return [] as readonly InstalledSkill[];
          }),
        ),
      );

    return BitSkills.of({ ensure, forRole });
  });
