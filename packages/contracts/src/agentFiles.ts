/**
 * A target's agent definitions, as files (goal port slice F, the operator's decision of
 * 2026-11-20).
 *
 * The operator keeps the real definitions in one git-tracked folder and points each target's
 * Settings at it; git does the versioning, so nothing here hashes, diffs or versions a file.
 * Each `*.md` file is one agent: YAML front matter `name`, `role` and `description`, and
 * the body is its persona. A file holds no model (the pill picks it) and no tools: a role's
 * tools and credential come from the role in code (`@bit/prompts`'s role list), never from
 * a file.
 *
 * **Refresh is the only read.** bit keeps the set it last loaded for a target and every
 * session starts from it, so an agent editing files in the folder changes nothing until the
 * operator presses Refresh (or changes the path, which loads it the same way).
 *
 * A stored reference to an agent — a goal's chain, its default worker, a suggested worker,
 * an attempt's `definition_id` — is its **name**. The seeded files keep the names bit's
 * built-in definitions had (`main-agent`, `challenger`, `worker`, `goal-agent`, `importer`),
 * so references made before files existed still name them. A name the loaded set no longer
 * holds is refused by name where it is needed, never replaced by another agent.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { PromptRole } from "./prompts";

/** An agent's name: a–z, 0–9 and hyphens, no leading or trailing hyphen, at most 64. */
export const AGENT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The longest an agent's description may be: one line in a picker. */
export const MAX_AGENT_DESCRIPTION_CHARS = 300;

/** The folder name bit seeds in a target's workspace (or its data folder). */
export const AGENT_FOLDER_NAME = "agent_definitions";

/** One agent of the loaded set, as pickers and Target settings list it. */
export const LoadedAgentView = Schema.Struct({
  name: Schema.String,
  role: PromptRole,
  description: Schema.String,
  /** The file it was read from, relative to the folder. */
  file: Schema.String,
});
export type LoadedAgentView = typeof LoadedAgentView.Type;

/** A file of the folder that is not offered, and why. */
export const AgentFileProblem = Schema.Struct({
  file: Schema.String,
  problem: Schema.String,
});
export type AgentFileProblem = typeof AgentFileProblem.Type;

/** Target settings › Agents: the folder, the set last loaded from it, and what was refused. */
export const AgentFolderView = Schema.Struct({
  targetId: Schema.String,
  /** The folder this target reads, absolute. */
  folder: Schema.String,
  /** The folder bit made for this target: its workspace's, or its data folder's. */
  defaultFolder: Schema.String,
  /** When the set below was loaded; `null` before the first load. */
  loadedAt: Schema.NullOr(Schema.Finite),
  agents: Schema.Array(LoadedAgentView),
  problems: Schema.Array(AgentFileProblem),
  /**
   * Why the last load of {@link folder} read nothing — missing, not a folder, unreadable.
   * The set above is then the one loaded before it. `null` when the last load worked.
   */
  error: Schema.NullOr(Schema.String),
});
export type AgentFolderView = typeof AgentFolderView.Type;

/** Point a target at another folder; it is loaded at once, as Refresh does. */
export const AgentFolderDraft = Schema.Struct({
  folder: Schema.Trim.check(Schema.isNonEmpty()),
});
export type AgentFolderDraft = typeof AgentFolderDraft.Type;

/** A folder path the server cannot use at all (not absolute). Nothing was changed. */
export class AgentFolderInvalid extends Schema.TaggedError<AgentFolderInvalid>()(
  "AgentFolderInvalid",
  { detail: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `agent folder refused: ${this.detail}`;
  }
}

/**
 * Why an agent name cannot be used here, in the words a refusal gives: it is not in the
 * target's loaded set, or it is an agent of another role.
 */
export const agentNameProblem = (
  name: string,
  role: PromptRole,
  agents: readonly { readonly name: string; readonly role: PromptRole }[],
  roleWords: string,
): string | undefined => {
  const found = agents.find((agent) => agent.name === name);
  if (found === undefined)
    return `No agent '${name}' is in this target's loaded agent definitions. Add its file to the agent definitions folder and press Refresh in Target settings › Agents, or pick another ${roleWords}.`;
  if (found.role !== role)
    return `The agent '${name}' is a ${found.role} agent, not a ${roleWords}.`;
  return undefined;
};
