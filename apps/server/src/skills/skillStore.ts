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
 * **Never inside an agent's working folder** (D6), so no harness reads a worker-writable copy
 * as its own, and refreshing it is not tied to migrations: the bytes are the running build's,
 * whatever the database says.
 *
 * ## The operator's skills (findings loop F3)
 *
 * The operator writes skills as files in a target's agent definitions folder, which is in the
 * workspace: any worker can write there. **A harness is never handed those files.** A scan
 * copies them into the target's skill records, and at each session start bit renders the
 * records' text into a managed copy of its own, beside `<root>/skills/` and held to the same
 * rules — exact bytes, read-only, everything else removed, re-checked at every session start:
 *
 * ```
 * <root>/target-skills/                   bit's own
 *   <target id>/<role>/                   one managed folder per target and role, 0555
 *     .bit-skills.json                    0444, the names bit manages there
 *     <name>/                             one Claude Code plugin per skill, as above
 *       .claude-plugin/plugin.json        {"name":"bit-<name>","description":…}
 *       skills/<name>/SKILL.md            front matter (name, description) + body
 * ```
 *
 * `<role>` is `planner` or `worker`. Per target, so two targets' skills of one name never
 * share a file; per role, so a planner skill and a worker skill of one name do not either.
 * The harness-visible name is the operator's `name`, exactly as for a bundled skill: Claude
 * Code lists `bit-<name>:<name>` (the plugin's name is in `plugin.json`, not its path), Pi
 * `<name>`. An operator's skill cannot take a bundled skill's name (the scan refuses it), so
 * one session never holds two skills of one name.
 *
 * A managed folder holds **every** skill its target offers the role, not only the ones the
 * starting session is handed: two workers of different intents run at once, and making the
 * folder match one of them would take the other's skills away. A session is handed only the
 * plugin folders of its own skills; which those are is `sessionSkills.ts`.
 *
 * **Guidance, not authority.** A session is never refused for want of a skill:
 * {@link BitSkills.forRole} answers without the skills whose folder cannot be made right, and
 * logs it.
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

import {
  MAX_SKILL_DESCRIPTION_CHARS,
  isSkillName,
  type PromptRole,
  type SkillRole,
} from "@bit/contracts";
import { ROLE_TOOLS } from "@bit/prompts";
import { Context, Data, Effect, Layer, Option, Semaphore } from "effect";

import { isTargetId } from "../persistence/fleet";
import { BIT_SKILLS, type BitSkill } from "./catalogue";

/** The list of skills bit manages, beside them. */
export const MANIFEST_FILE = ".bit-skills.json";

const FILE_MODE = 0o444;
const FOLDER_MODE = 0o555;
/** What bit gives itself for a moment to change a read-only folder. */
const WRITABLE_FOLDER_MODE = 0o755;

/** The folder beside `<root>/skills/` that holds every target's managed skills. */
export const TARGET_SKILLS_DIRECTORY = "target-skills";

/** One skill as the harnesses are handed it. */
export interface InstalledSkill {
  readonly name: string;
  /** The Claude Code plugin folder: `<managed folder>/<name>`. */
  readonly pluginDir: string;
  /** The Pi `--skill` folder, holding `SKILL.md`: `<pluginDir>/skills/<name>`. */
  readonly skillDir: string;
}

/** What a skill's two files are rendered from. */
export interface SkillText {
  readonly name: string;
  /** One line, at most 1024 characters. */
  readonly description: string;
  /** The `SKILL.md` body after the front matter. */
  readonly body: string;
}

/**
 * The operator's skills a session is handed (findings loop F3), from its target's records.
 *
 * `offered` is every skill the target offers `role` now — what the managed folder is made to
 * hold. `names` are the ones this session gets, in order: a name that is not offered (its
 * folder is gone, or its file broke since it was chosen) is skipped and logged.
 */
export interface TargetSkills {
  readonly targetId: string;
  readonly role: SkillRole;
  readonly offered: readonly SkillText[];
  readonly names: readonly string[];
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

/**
 * What is wrong with a skill's name or description as text bit would render, one sentence per
 * problem. The name becomes a folder and a plugin name, and the description a line of front
 * matter, so both are held to the Agent Skills rule whoever wrote them.
 */
const invalidText = (skill: SkillText): string[] => {
  const problems: string[] = [];
  if (!isSkillName(skill.name))
    problems.push(
      `'${skill.name}' is not a lowercase hyphenated name of at most 64 characters`,
    );
  if (
    skill.description.trim() === "" ||
    skill.description.length > MAX_SKILL_DESCRIPTION_CHARS ||
    /[\r\n]/.test(skill.description)
  )
    problems.push(
      `'${skill.name}' has a description that is empty, longer than 1024 characters or more than one line`,
    );
  return problems;
};

/** What is wrong with a catalogue, one sentence per problem; `[]` when nothing is. */
export const invalidSkills = (skills: readonly BitSkill[]): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    problems.push(...invalidText(skill));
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
export const renderSkill = (skill: SkillText): readonly RenderedFile[] => [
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
     * The skills a session of `role` is handed: bit's own whose tools the role holds, after
     * {@link ensure}, then the operator's skills `target` names, after its target's managed
     * folder is made to match `target.offered` (this module's header). Either part is left
     * out, logged, when its folder cannot be made right.
     */
    readonly forRole: (
      role: PromptRole,
      target?: TargetSkills,
    ) => Effect.Effect<readonly InstalledSkill[]>;
  }
>()("bit/skills/BitSkills") {
  /**
   * bit's skills, kept under `directory` (`FleetPaths.skillsDirectory`); the targets' own
   * beside it, under {@link TARGET_SKILLS_DIRECTORY}.
   */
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

/**
 * Makes `directory` hold exactly `skills` (this module's header), synchronously; throws on a
 * filesystem failure. What it removes goes through `graveyard`, which is outside every
 * managed folder.
 */
const reconcile = (
  directory: string,
  skills: readonly SkillText[],
  graveyard: string,
): readonly InstalledSkill[] => {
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

/**
 * A folder on the way to a managed one, made a real folder: a link or a file in its place is
 * removed first, so a managed folder is never reached through one.
 */
const realFolder = (path: string, graveyard: string): void => {
  const info = entryAt(path);
  if (info !== undefined && !info.isDirectory()) removeEntry(path, graveyard);
  if (info === undefined || !info.isDirectory())
    mkdirSync(path, { recursive: true, mode: WRITABLE_FOLDER_MODE });
};

/**
 * bit's skills under `directory`, from `catalogue` (bit's own unless a test says), and the
 * targets' managed skills under `targetDirectory` (beside `directory` unless a test says).
 */
export const makeBitSkills = (input: {
  readonly directory: string;
  readonly catalogue?: readonly BitSkill[] | undefined;
  readonly targetDirectory?: string | undefined;
}): Effect.Effect<BitSkills["Service"]> =>
  Effect.gen(function* () {
    const skills = input.catalogue ?? BIT_SKILLS;
    const targetDirectory =
      input.targetDirectory ??
      join(dirname(input.directory), TARGET_SKILLS_DIRECTORY);
    const graveyard = graveyardOf(input.directory);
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
              try: () => reconcile(input.directory, skills, graveyard),
              catch: (cause) =>
                new SkillsUnavailable({
                  message: `bit's skills could not be written to ${input.directory}: ${String(cause)}`,
                }),
            }),
          );

    /**
     * The operator's skills `target` names, from its target's managed folder made to match
     * what the target offers now. Skips, with one log line, a skill whose text bit will not
     * render, one that takes a bundled skill's name, and a name that is not offered.
     */
    const forTarget = (target: TargetSkills) =>
      Effect.gen(function* () {
        if (!isTargetId(target.targetId)) {
          yield* Effect.logWarning(
            "a target's skills were not written: its id is not one bit builds a path from",
            { targetId: target.targetId },
          );
          return [] as readonly InstalledSkill[];
        }
        const usable: SkillText[] = [];
        for (const skill of target.offered) {
          const wrong = [
            ...invalidText(skill),
            ...(skills.some((own) => own.name === skill.name)
              ? [`'${skill.name}' is the name of one of bit's own skills`]
              : []),
            ...(usable.some((other) => other.name === skill.name)
              ? [`'${skill.name}' is named twice`]
              : []),
          ];
          if (wrong.length === 0) usable.push(skill);
          else
            yield* Effect.logWarning(
              "one of a target's skills is not handed to its sessions",
              { targetId: target.targetId, role: target.role, detail: wrong },
            );
        }
        const installed = yield* Semaphore.withPermit(lock)(
          Effect.try({
            try: () => {
              realFolder(targetDirectory, graveyard);
              realFolder(join(targetDirectory, target.targetId), graveyard);
              return reconcile(
                join(targetDirectory, target.targetId, target.role),
                usable,
                graveyard,
              );
            },
            catch: (cause) => String(cause),
          }),
        ).pipe(
          Effect.catch((detail) =>
            Effect.as(
              Effect.logWarning(
                "a target's skills could not be written; its session starts without them",
                { targetId: target.targetId, role: target.role, detail },
              ),
              [] as readonly InstalledSkill[],
            ),
          ),
        );
        const handed: InstalledSkill[] = [];
        for (const name of new Set(target.names)) {
          const found = installed.find((entry) => entry.name === name);
          if (found !== undefined) handed.push(found);
          else
            yield* Effect.logInfo(
              "a skill chosen for a session is not offered any more; the session starts without it",
              { targetId: target.targetId, role: target.role, skill: name },
            );
        }
        return handed as readonly InstalledSkill[];
      });

    const bundledFor = (role: PromptRole) =>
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

    const forRole = (role: PromptRole, target?: TargetSkills) =>
      target === undefined
        ? bundledFor(role)
        : Effect.zipWith(bundledFor(role), forTarget(target), (own, theirs) => [
            ...own,
            ...theirs,
          ]);

    return BitSkills.of({ ensure, forRole });
  });
