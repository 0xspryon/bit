/**
 * A target's agent definitions, as files bit reads into its database (goal port slice F;
 * A10 T1–T8, bug-forge D).
 *
 * The operator keeps the definitions in one folder — ideally git-tracked — and points each
 * target's settings at it. The folder holds `agents/` (one `*.md` file per agent: YAML front
 * matter `name`, `role` and `description`, and the body, the agent's standing instructions —
 * its system prompt) and `briefs/` (phase E). A file holds no model (the pill picks it) and
 * no tools: a role's tools and credential come from the role in code (`@bit/prompts`'s role
 * list), never from a file.
 *
 * **A scan reads the folder** — 10 s after the server starts, and on Refresh; nothing in
 * between. Each scan copies every definition into bit's database as a record linked to its
 * file, and **sessions run from the stored copy**. A file that disappears leaves its record,
 * marked file missing, still running on its stored text; Delete (only then) removes it.
 *
 * **bit writes to the folder only to seed it**: when `agents/` has no `.md` file, bit writes
 * its default definitions there and records which revision of each it wrote. It never edits
 * or deletes a file, so a folder several targets share is safe from any one of them.
 *
 * Hashes of the file text are display-only: they drive the `new`/`changed` marks and the
 * `default`/`edited` labels, never what runs.
 *
 * A stored reference to an agent — a goal's chain, its default worker, an intent's worker
 * list, an attempt's `definition_id` — is its **name**. The seeded files keep the names bit's
 * built-in definitions had (`main-agent`, `challenger`, `worker`, `goal-agent`, `importer`).
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { PromptRole } from "./prompts";

/**
 * Why Delete… is disabled while a definition's file is in the folder (A10 T2, T5, T7): the
 * hint under the row menu's item and the header button's title.
 */
export const AGENT_DELETE_DISABLED_HINT =
  "Remove the file from the folder first. Delete is offered once bit sees the file missing.";

/** An agent's name: a–z, 0–9 and hyphens, no leading or trailing hyphen, at most 64. */
export const AGENT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The longest an agent's description may be: one line in a picker. */
export const MAX_AGENT_DESCRIPTION_CHARS = 300;

/** The folder name bit seeds in a target's workspace (or its data folder). */
export const AGENT_FOLDER_NAME = "agent_definitions";

/**
 * The halves of an agent definitions folder (A10, bug-forge D): `agents/` holds one `.md`
 * file per agent definition, `briefs/` one per brief (phase E). The target's folder setting
 * names the folder that holds both; each half is scanned and seeded on its own. The
 * operator's skills are a third part, `skills/` (`skillFiles.ts`): scanned with them, never
 * seeded.
 */
export const AGENTS_SUBFOLDER = "agents";
export const BRIEFS_SUBFOLDER = "briefs";

/**
 * The comment line bit writes into each file it seeds (A10 T4/T5). "default" versus "edited"
 * ignores it, so an operator deleting it does not make a default file edited.
 *
 * Briefs are still seeded with it. Agent files were, until Follow-ups L: an agent file still
 * carrying it is read exactly as one carrying {@link AGENT_SEEDED_COMMENT}.
 */
export const SEEDED_COMMENT =
  "Seeded by bit. This file is yours: bit never edits it.";

/**
 * The comment line bit writes into each agent file it seeds (Follow-ups L, fui R1-n2): a file
 * still exactly as bit seeded it is brought up to bit's newer default at a scan; one the
 * operator edited is never written again. Ignored by the hashes, like {@link SEEDED_COMMENT}.
 */
export const AGENT_SEEDED_COMMENT =
  "Seeded by bit. While you leave it as seeded, bit brings it up to its newer default; once you edit it, it is yours and bit never edits it.";

/**
 * How a definition stands against bit's defaults (A10 T2): `default` — one of bit's default
 * names, with bit's default text; `edited` — a default name whose file differs; `custom` —
 * any other name.
 */
export const AgentLabel = Schema.Literals(["default", "edited", "custom"]);
export type AgentLabel = typeof AgentLabel.Type;

/** What the scan before this one did not have (`new`), or had with other text (`changed`). */
export const AgentMark = Schema.Literals(["new", "changed"]);
export type AgentMark = typeof AgentMark.Type;

/**
 * Where a record's file stands after the last scan (A10 T7): `loaded` — read from its file;
 * `file_missing` — no file in the folder defines it any more; `claimed_twice` — two or more
 * files name it, so neither is offered; `file_not_offered` — its file is still in the folder
 * but broken or unreadable, so it is listed under not offered with its reason (bug-forge D
 * fix 1, M1). Either way but `loaded` it keeps running on the text last loaded, and only
 * `file_missing` may be deleted: a file that is still there is not missing.
 */
export const AgentFileState = Schema.Literals([
  "loaded",
  "file_missing",
  "claimed_twice",
  "file_not_offered",
]);
export type AgentFileState = typeof AgentFileState.Type;

/** One agent bit holds for a target, as Target settings › Agents lists it. */
export const LoadedAgentView = Schema.Struct({
  name: Schema.String,
  role: PromptRole,
  description: Schema.String,
  /** The file it was last read from, relative to `agents/`. */
  file: Schema.String,
  label: AgentLabel,
  /** What the last scan found new or changed about it; `null` when neither. */
  mark: Schema.NullOr(AgentMark),
  state: AgentFileState,
  /** While `claimed_twice`: every file that names it. */
  claimedBy: Schema.Array(Schema.String),
  /** When its stored text was last read from its file. */
  loadedAt: Schema.Finite,
  /**
   * Where it is used, one entry per setting kind: "Goal defaults · main agent",
   * "3 goals · main agent", "2 intents · worker lists". Empty when it is not used.
   */
  usedBy: Schema.Array(Schema.String),
  /** The same, short, for a row: "Goal defaults · 2 goals". `null` when it is not used. */
  usedByShort: Schema.NullOr(Schema.String),
});
export type LoadedAgentView = typeof LoadedAgentView.Type;

/** A file of the folder that is not offered, and why. */
export const AgentFileProblem = Schema.Struct({
  file: Schema.String,
  problem: Schema.String,
});
export type AgentFileProblem = typeof AgentFileProblem.Type;

/** What moved since the scan before, and what is wrong now (A10 T2, T7). */
export const AgentScanSummary = Schema.Struct({
  new: Schema.Int,
  changed: Schema.Int,
  fileMissing: Schema.Int,
  claimedTwice: Schema.Int,
  notOffered: Schema.Int,
});
export type AgentScanSummary = typeof AgentScanSummary.Type;

/** Target settings › Agents: the folder, the agents bit holds from it, and what was refused. */
export const AgentFolderView = Schema.Struct({
  targetId: Schema.String,
  /** The folder this target reads, absolute: it holds `agents/` and `briefs/`. */
  folder: Schema.String,
  /** The folder bit made for this target: its workspace's, or its data folder's. */
  defaultFolder: Schema.String,
  /** `<folder>/agents`, where the definitions are. */
  agentsFolder: Schema.String,
  /** When the last scan that read the folder ended; `null` before the first. */
  loadedAt: Schema.NullOr(Schema.Finite),
  /** A scan is running now (10 s after launch, or a Refresh). */
  scanning: Schema.Boolean,
  /** The last scan seeded the folder: how many files, when. `null` when it did not. */
  seeded: Schema.NullOr(
    Schema.Struct({ count: Schema.Int, at: Schema.Finite }),
  ),
  summary: AgentScanSummary,
  agents: Schema.Array(LoadedAgentView),
  problems: Schema.Array(AgentFileProblem),
  /**
   * `.md` files the last scan found directly in {@link folder}, outside `agents/` — the old
   * layout's. bit does not read them (no migration): Agents says so in one line.
   */
  ignoredFiles: Schema.Array(Schema.String),
  /**
   * Why the last scan of {@link folder} read nothing — missing, not a folder, unreadable.
   * The agents above are the ones loaded before it. `null` when the last scan worked.
   */
  error: Schema.NullOr(Schema.String),
});
export type AgentFolderView = typeof AgentFolderView.Type;

/** Where a definition's model comes from: a pill, and the setting that holds it. */
export const AgentModelUse = Schema.Struct({
  where: Schema.String,
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
});
export type AgentModelUse = typeof AgentModelUse.Type;

/** One definition, read-only (A10 T5, T6). */
export const AgentDetailView = Schema.Struct({
  targetId: Schema.String,
  agent: LoadedAgentView,
  /** The file's absolute path. */
  path: Schema.String,
  /** The comment lines of its front matter, as read (without `# `). */
  comments: Schema.Array(Schema.String),
  /** The file's body: its stored text, the agent's system prompt. */
  body: Schema.String,
  /**
   * bit's default text for this name when bit ships other text than it seeded into the file
   * and the file differs from it (A10 T5's "bit's default changed since this file was
   * seeded"); `null` otherwise.
   */
  newerDefault: Schema.NullOr(Schema.String),
  /** The pills that run it, where a chain names it. */
  models: Schema.Array(AgentModelUse),
});
export type AgentDetailView = typeof AgentDetailView.Type;

/** One place a deleted agent is used, and what happens there (A10 T7b). */
export const AgentDeletePlace = Schema.Struct({
  where: Schema.String,
  what: Schema.String,
});
export type AgentDeletePlace = typeof AgentDeletePlace.Type;

/** What deleting an agent would do, or why it is refused (A10 T7b). */
export const AgentDeletePlan = Schema.Struct({
  name: Schema.String,
  role: PromptRole,
  state: AgentFileState,
  file: Schema.String,
  folder: Schema.String,
  /** Delete is offered only once its file is missing. */
  deletable: Schema.Boolean,
  /**
   * The other targets whose folder setting is the same folder: they show the agent as file
   * missing too, and each deletes its own copy (A10 T7b).
   */
  otherTargets: Schema.Array(Schema.String),
  places: Schema.Array(AgentDeletePlace),
  /** Set when the delete is refused: why, and the settings to change first. */
  refusal: Schema.NullOr(
    Schema.Struct({
      reason: Schema.String,
      places: Schema.Array(AgentDeletePlace),
    }),
  ),
});
export type AgentDeletePlan = typeof AgentDeletePlan.Type;

/** Point a target at another folder; it is scanned at once, as Refresh does. */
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

/** No agent of that name is held for the target. */
export class AgentNotFound extends Schema.TaggedError<AgentNotFound>()(
  "AgentNotFound",
  { agentName: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The delete was refused (A10 T7b): its file is still in the folder, or a setting that must
 * have an agent of its role has no default-named one to fall back to. Nothing was changed.
 */
export class AgentDeleteRefused extends Schema.TaggedError<AgentDeleteRefused>()(
  "AgentDeleteRefused",
  { agentName: Schema.String, detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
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
