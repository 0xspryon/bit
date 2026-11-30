/**
 * Skill files: reading `skills/` (findings loop F3). The layout and the rules of one file are
 * `@bit/contracts`' `skillFiles.ts`; this module is the read:
 *
 * ```
 * skills/planner/<name>/SKILL.md
 * skills/worker/<name>/SKILL.md
 * ```
 *
 * Every folder directly under a role's folder is one skill, offered or not. One that cannot
 * be offered is listed with why, in a sentence the operator can act on: no `SKILL.md`, a file
 * bit cannot read, front matter that is missing or not YAML, a `name` or `description` that is
 * missing, a name that breaks the Agent Skills naming rule or differs from its folder, an
 * `agent_role` that is missing or disagrees with the folder it is in, a name bit's own skills
 * use, an empty body, and a name another folder of the role is named after (the duplicate
 * alone: the folder named after the skill stays offered). The same name in both roles is two
 * skills.
 *
 * Only `SKILL.md` is read: other files in a skill's folder are not delivered to a session.
 * Entries that are not folders, and folders whose name starts with a dot, are not skills.
 *
 * Reading never writes. **A folder is read only by a scan** (`skillSets.ts`).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_NAME_CHARS,
  SKILL_FILE,
  SKILL_ROLES,
  SkillRole,
  isSkillName,
} from "@bit/contracts";
import { Schema } from "effect";

/** The largest `SKILL.md` bit reads: a skill is a procedure, not a manual. */
export const MAX_SKILL_FILE_BYTES = 256 * 1024;

/** One skill folder as a read found it. */
export interface ReadSkill {
  readonly role: SkillRole;
  /** The folder's name under `skills/<role>/`. */
  readonly folder: string;
  /** The name the file gives, when it gives one that is text. */
  readonly name: string | null;
  /** The description on one line, when the file gives one. */
  readonly description: string | null;
  /** The text after the front matter; empty unless the skill is offered. */
  readonly body: string;
  /** The file as read; empty when it could not be read. */
  readonly text: string;
  /** Why it is not offered, or null when it is. */
  readonly problem: string | null;
}

/** What reading `skills/` found. */
export type SkillFolderRead =
  | { readonly _tag: "read"; readonly skills: readonly ReadSkill[] }
  | { readonly _tag: "unreadable"; readonly detail: string };

const isRole = Schema.is(SkillRole);

const NAME_RULE = `a skill's name is lowercase letters, digits and single hyphens, at most ${String(MAX_SKILL_NAME_CHARS)} characters`;

/**
 * One `SKILL.md`'s text, as the skill it is or the reason it is not offered. `reserved` holds
 * the names of bit's own bundled skills: a session may be handed both, and both harnesses
 * list a skill by its name.
 */
export const parseSkillFile = (
  role: SkillRole,
  folder: string,
  text: string,
  reserved: ReadonlySet<string> = new Set(),
): ReadSkill => {
  const base = { role, folder, text, body: "" };
  const unmarked = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const normalised = unmarked.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalised);
  if (match === null)
    return {
      ...base,
      name: null,
      description: null,
      problem: `no front matter: ${SKILL_FILE} starts with front matter naming its name, description and agent_role`,
    };
  let front: unknown;
  try {
    front = Bun.YAML.parse(match[1] ?? "");
  } catch (cause) {
    return {
      ...base,
      name: null,
      description: null,
      // The usual cause is a description holding ": ", which YAML reads as a nested key.
      problem: `the front matter is not valid YAML (${cause instanceof Error ? cause.message : String(cause)}): put a value that contains a colon in double quotes`,
    };
  }
  if (front === null || typeof front !== "object" || Array.isArray(front))
    return {
      ...base,
      name: null,
      description: null,
      problem: "the front matter is not a set of keys",
    };
  const fields = front as Record<string, unknown>;
  const name = typeof fields["name"] === "string" ? fields["name"] : null;
  const description =
    typeof fields["description"] === "string" &&
    fields["description"].trim() !== ""
      ? fields["description"].trim().replace(/\s+/g, " ")
      : null;
  const agentRole = fields["agent_role"];
  const problem = ((): string | null => {
    if (name === null)
      return fields["name"] === undefined || fields["name"] === null
        ? "no name: front matter needs name, description and agent_role"
        : // YAML reads `name: 123` or `name: true` as a number or a truth value.
          `name is not text (YAML reads it as ${Array.isArray(fields["name"]) ? "a list" : typeof fields["name"] === "object" ? "a set of keys" : `a ${typeof fields["name"]}`}): put the name in double quotes`;
    if (!isSkillName(name)) return `name '${name}': ${NAME_RULE}`;
    if (description === null)
      return "no description: front matter needs name, description and agent_role";
    if (description.length > MAX_SKILL_DESCRIPTION_CHARS)
      return `description is ${String(description.length)} characters; at most ${String(MAX_SKILL_DESCRIPTION_CHARS)}`;
    if (typeof agentRole !== "string" || !isRole(agentRole))
      return typeof agentRole === "string"
        ? `agent_role '${agentRole}': a skill's agent_role is planner or worker`
        : "no agent_role: front matter needs name, description and agent_role";
    if (agentRole !== role)
      return `agent_role is ${agentRole}, but the skill is in skills/${role}/: move its folder to skills/${agentRole}/ or change agent_role`;
    if (name !== folder)
      return `name '${name}' differs from its folder '${folder}': a skill's folder is named after it`;
    if (reserved.has(name))
      return `'${name}' is the name of one of bit's own skills: give this one another name`;
    if ((match[2] ?? "").trim() === "")
      return "the body is empty: it is the skill's text";
    return null;
  })();
  return {
    ...base,
    name,
    description,
    body: problem === null ? (match[2] ?? "").trim() : "",
    problem,
  };
};

/** One skill folder: its `SKILL.md`, read and parsed, or why it could not be. */
const readSkill = (
  role: SkillRole,
  roleFolder: string,
  folder: string,
  reserved: ReadonlySet<string>,
): ReadSkill => {
  const unread = (problem: string): ReadSkill => ({
    role,
    folder,
    name: null,
    description: null,
    body: "",
    text: "",
    problem,
  });
  const path = join(roleFolder, folder, SKILL_FILE);
  try {
    const info = statSync(path);
    if (!info.isFile()) return unread(`${SKILL_FILE} is not a file`);
    if (info.size > MAX_SKILL_FILE_BYTES)
      return unread(
        `${SKILL_FILE} is ${String(info.size)} bytes; at most ${String(MAX_SKILL_FILE_BYTES)}`,
      );
    return parseSkillFile(role, folder, readFileSync(path, "utf8"), reserved);
  } catch (cause) {
    const code = (cause as { code?: string }).code;
    return unread(
      code === "ENOENT"
        ? `the folder holds no ${SKILL_FILE}`
        : `${SKILL_FILE} could not be read (${code ?? String(cause)})`,
    );
  }
};

/**
 * Reads `skillsFolder`: every folder under `planner/` and `worker/`, by role then by name.
 * A role's folder that is missing holds no skills; one bit cannot list makes the whole read
 * `unreadable`, so the records before it stay.
 */
export const readSkillFolder = (
  skillsFolder: string,
  reserved: ReadonlySet<string> = new Set(),
): SkillFolderRead => {
  if (!isAbsolute(skillsFolder))
    return {
      _tag: "unreadable",
      detail: `'${skillsFolder}' is not an absolute path`,
    };
  const skills: ReadSkill[] = [];
  for (const role of SKILL_ROLES) {
    const roleFolder = join(skillsFolder, role);
    let folders: string[];
    try {
      folders = readdirSync(roleFolder)
        .filter((name) => !name.startsWith("."))
        .filter((name) => {
          try {
            return statSync(join(roleFolder, name)).isDirectory();
          } catch {
            return false;
          }
        })
        .sort();
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      if (code === "ENOENT") continue;
      return {
        _tag: "unreadable",
        detail: `'${roleFolder}' could not be read (${code ?? String(cause)})`,
      };
    }
    const read = folders.map((folder) =>
      readSkill(role, roleFolder, folder, reserved),
    );
    /*
     * A name two folders of one role claim (F3 review 1, L2). The folder named after the
     * skill is that skill and stays as it read; any other folder naming it is the
     * duplicate, and only it is not offered. Two folders naming a skill neither is named
     * after are each refused already, for a name that differs from the folder.
     */
    for (const skill of read)
      skills.push(
        skill.name !== null &&
          skill.name !== skill.folder &&
          folders.includes(skill.name)
          ? {
              ...skill,
              body: "",
              problem: `duplicate name '${skill.name}': skills/${role}/${skill.name} is that skill. Give this one its folder's name, '${skill.folder}', or remove it.`,
            }
          : skill,
      );
  }
  return { _tag: "read", skills };
};
