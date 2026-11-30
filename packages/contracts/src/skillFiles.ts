/**
 * The operator's skills, as files bit reads into its database (findings loop F3).
 *
 * A skill is how to do one thing well, opened by an agent when it is about to do it. The
 * operator writes them beside a target's agents and briefs, split by who they are for:
 *
 * ```
 * <agent definitions folder>/skills/
 *   planner/<name>/SKILL.md      handed to every planner round's main agent
 *   worker/<name>/SKILL.md       handed to the workers of the intents that chose it
 * ```
 *
 * `SKILL.md` starts with YAML front matter — `name` (the folder's name), `description` (one
 * line: when to open it; the planner chooses a worker skill from it alone) and `agent_role`
 * (`planner` or `worker`, the folder it is in) — and its body is the skill. Any other key is
 * ignored: bit hands a harness its own rendering, which carries the name and the description
 * only.
 *
 * **A scan reads the folder**, with the agents and the briefs: 10 s after the server starts
 * and on Refresh, nothing in between. Each scan replaces the target's skill records with what
 * it read: a skill bit can use is *offered*, any other is *not offered* with the reason, and
 * one whose folder is gone simply leaves the records. bit never writes or deletes a skill; it
 * only makes the two empty folders.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { AgentMark } from "./agentFiles";

/** The third part of an agent definitions folder, beside `agents/` and `briefs/`. */
export const SKILLS_SUBFOLDER = "skills";

/** The file a skill's folder holds. */
export const SKILL_FILE = "SKILL.md";

/** Who a skill is for: the folder it is in, and its `agent_role`. */
export const SKILL_ROLES = ["planner", "worker"] as const;
export const SkillRole = Schema.Literals(SKILL_ROLES);
export type SkillRole = typeof SkillRole.Type;

/**
 * A skill's name: lowercase letters, digits and single hyphens, at most
 * {@link MAX_SKILL_NAME_CHARS} — the Agent Skills rule both harnesses follow, and the rule
 * bit's own bundled skills are held to.
 */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_CHARS = 64;

/** Whether `name` is a skill name. */
export const isSkillName = (name: string): boolean =>
  name.length <= MAX_SKILL_NAME_CHARS && SKILL_NAME.test(name);

/** The longest a skill's description may be (the Agent Skills rule). */
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;

/** One skill folder as bit holds it after the last scan. */
export const SkillRecordView = Schema.Struct({
  role: SkillRole,
  /** Its folder's name under `skills/<role>/`: what identifies it on disk. */
  folder: Schema.String,
  /** The name its file gives, when it gives one bit can read. */
  name: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  /** Whether sessions are handed it. */
  offered: Schema.Boolean,
  /** Why it is not offered; `null` when it is. */
  problem: Schema.NullOr(Schema.String),
  /** What the last scan found new or changed about it; `null` when neither. */
  mark: Schema.NullOr(AgentMark),
  /** The file as read, whole; empty when it could not be read. */
  fileText: Schema.String,
  /** When this text was first read. */
  loadedAt: Schema.Finite,
});
export type SkillRecordView = typeof SkillRecordView.Type;

/** What the last scan found against the one before it. */
export const SkillScanSummary = Schema.Struct({
  new: Schema.Int,
  changed: Schema.Int,
  /** Skills the scan before held whose folder is gone: they left the records. */
  gone: Schema.Int,
  notOffered: Schema.Int,
});
export type SkillScanSummary = typeof SkillScanSummary.Type;

/** A target's skills: the folder, the records bit holds from it, and the last scan. */
export const SkillFolderView = Schema.Struct({
  targetId: Schema.String,
  /** `<agent definitions folder>/skills`, absolute. */
  skillsFolder: Schema.String,
  /** When the folder was last read; `null` before the first scan. */
  loadedAt: Schema.NullOr(Schema.Finite),
  scanning: Schema.Boolean,
  summary: SkillScanSummary,
  /** Planner skills first, then worker skills, each by folder name. */
  skills: Schema.Array(SkillRecordView),
  /** Why the folder could not be read at the last scan; the records before it then stay. */
  error: Schema.NullOr(Schema.String),
});
export type SkillFolderView = typeof SkillFolderView.Type;
