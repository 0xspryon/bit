/**
 * A target's briefs, as files bit reads into its database (A10 B1–B8, bug-forge E).
 *
 * A brief is a message bit sends into a session that already exists, at one fixed moment.
 * The moments are bit's (`@bit/prompts`' catalogue): **when a brief is sent is always bit's
 * decision, never a file's** — a file changes only the wording. The files live in `briefs/`
 * beside `agents/` in the target's agent definitions folder: one file per moment, the name
 * free, the front matter naming the moment (`brief: next-worker-handoff`).
 *
 * The rules are the agent files' (bug-forge D):
 *
 * - **A scan reads the folder** (10 s after launch, Refresh — one Refresh reads both halves)
 *   and copies each brief into bit's database; sessions get the stored copy from their next
 *   brief on.
 * - **With no file for a moment, bit sends its own text** (`bit's text`).
 * - **bit writes to the folder only to seed it**: `briefs/` with no `.md` file gets one file
 *   per moment, at target creation and on any scan. A folder with any `.md` file is never
 *   seeded. bit never edits or deletes a file.
 * - A file that disappears is **file missing**; bit keeps sending the text it last loaded.
 *   **Delete is offered only then**, and it removes bit's stored copy — the moment goes back to
 *   bit's text — never a file.
 * - A file that is there but broken, unreadable, a second file for a moment, or names an unknown
 *   moment is **not offered**, with the reason; bit sends the last good text, or its own.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { AgentFileState, AgentMark } from "./agentFiles";
import { PromptBriefId } from "./prompts";

/**
 * How a moment's text stands (A10 B1): `default` — its file is bit's text for the moment;
 * `edited` — its file differs; `builtin` — there is no file (shown "bit's text"), so bit sends
 * its own.
 */
export const BriefLabel = Schema.Literals(["default", "edited", "builtin"]);
export type BriefLabel = typeof BriefLabel.Type;

/** A file of `briefs/` that is not offered, why, and the moment it names when it names one. */
export const BriefFileProblem = Schema.Struct({
  file: Schema.String,
  problem: Schema.String,
  moment: Schema.NullOr(Schema.String),
});
export type BriefFileProblem = typeof BriefFileProblem.Type;

/** One of bit's moments as Target settings › Briefs lists it. */
export const BriefRowView = Schema.Struct({
  moment: PromptBriefId,
  label: BriefLabel,
  /** The file its stored text was last read from, relative to `briefs/`; null: none ever. */
  file: Schema.NullOr(Schema.String),
  mark: Schema.NullOr(AgentMark),
  /** Where its file stands; null while bit holds no stored copy (bit's text). */
  state: Schema.NullOr(AgentFileState),
  /** While `claimed_twice`: every file that names the moment. */
  claimedBy: Schema.Array(Schema.String),
  /** When its stored text was last read from its file; null without one. */
  loadedAt: Schema.NullOr(Schema.Finite),
  /** `{{ V.… }}` names its file uses that the moment does not have: sent as written. */
  unknownVariables: Schema.Array(Schema.String),
  /** Files in the folder naming this moment that are not offered (and are not its own). */
  notOffered: Schema.Array(BriefFileProblem),
  /**
   * What bit sends for it now: its stored text, or its own — `builtin` also when a stored
   * text is there and is not sent ({@link BriefRowView.fields.storedProblem}).
   */
  sending: Schema.Literals(["stored", "builtin"]),
  /**
   * Why its stored text is **not sent**: it breaks a rule a brief is checked against now —
   * loaded before the rule existed, say — so bit sends its built-in text instead (PC review
   * 1, PC-5). Null when the stored text is sent, and when none is stored.
   */
  storedProblem: Schema.NullOr(Schema.String),
});
export type BriefRowView = typeof BriefRowView.Type;

/** What moved since the scan before, and what is wrong now (A10 B1, B6). */
export const BriefScanSummary = Schema.Struct({
  new: Schema.Int,
  changed: Schema.Int,
  fileMissing: Schema.Int,
  claimedTwice: Schema.Int,
  notOffered: Schema.Int,
});
export type BriefScanSummary = typeof BriefScanSummary.Type;

/** Target settings › Briefs: the folder, every moment and what bit sends for it. */
export const BriefFolderView = Schema.Struct({
  targetId: Schema.String,
  /** The agent definitions folder, set on Agents: it holds `agents/` and `briefs/`. */
  folder: Schema.String,
  /** `<folder>/briefs`. */
  briefsFolder: Schema.String,
  /** When the last scan read `briefs/`; null before the first. */
  loadedAt: Schema.NullOr(Schema.Finite),
  /** A scan is running now: one scan reads agents and briefs. */
  scanning: Schema.Boolean,
  /** The last scan seeded `briefs/`: how many files, when. Null when it did not. */
  seeded: Schema.NullOr(
    Schema.Struct({ count: Schema.Int, at: Schema.Finite }),
  ),
  summary: BriefScanSummary,
  /** Every one of bit's moments, in list order. */
  briefs: Schema.Array(BriefRowView),
  problems: Schema.Array(BriefFileProblem),
  /** Why the last scan could not read `briefs/`; the stored texts stay. Null when it could. */
  error: Schema.NullOr(Schema.String),
});
export type BriefFolderView = typeof BriefFolderView.Type;

/** One brief, read-only (A10 B4, B5). */
export const BriefDetailView = Schema.Struct({
  targetId: Schema.String,
  brief: BriefRowView,
  /** The file's absolute path; null when bit holds no stored copy. */
  path: Schema.NullOr(Schema.String),
  /** The front matter's comment lines, as read (without `# `). */
  comments: Schema.Array(Schema.String),
  /** The stored body bit sends from, as written; null: bit sends its own text. */
  body: Schema.NullOr(Schema.String),
  /**
   * bit's current text for the moment, as a file's body, when bit ships other text than it
   * seeded into this file and the file differs from it (A10 B4's "bit's default changed since
   * this file was seeded"); null otherwise.
   */
  newerDefault: Schema.NullOr(Schema.String),
});
export type BriefDetailView = typeof BriefDetailView.Type;

/** What deleting a brief's stored copy does (A10 B7). */
export const BriefDeletePlan = Schema.Struct({
  moment: PromptBriefId,
  file: Schema.NullOr(Schema.String),
  /** `<folder>/briefs`. */
  folder: Schema.String,
  /** Offered only once its file is missing. */
  deletable: Schema.Boolean,
  /** Other targets whose folder setting is the same folder: they show it missing too. */
  otherTargets: Schema.Array(Schema.String),
});
export type BriefDeletePlan = typeof BriefDeletePlan.Type;

/** bit holds no stored copy of that moment for the target, or it is not one of bit's. */
export class BriefNotFound extends Schema.TaggedError<BriefNotFound>()(
  "BriefNotFound",
  { moment: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The delete was refused: its file is still in the folder. Nothing was changed. */
export class BriefDeleteRefused extends Schema.TaggedError<BriefDeleteRefused>()(
  "BriefDeleteRefused",
  { moment: Schema.String, detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}
