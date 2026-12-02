/**
 * Target settings › Briefs (A10 B1–B8, bug-forge E): what bit holds of a target's `briefs/`,
 * one brief read-only, and Delete. The folder itself is read only by the scan, which
 * `agentSets.ts` runs for both halves (`briefScan.ts` is the briefs half).
 *
 * Every one of bit's moments is listed, whether or not a file was ever loaded for it: a moment
 * with no stored copy is sent bit's own text (`builtin`, "bit's text"), so a moment is never
 * empty.
 *
 * Delete removes bit's stored copy of a moment whose file is missing — the moment goes back
 * to bit's text — and nothing else: no setting names a brief, and bit never deletes a file.
 */
import {
  AGENT_DELETE_DISABLED_HINT,
  BRIEFS_SUBFOLDER,
  BriefDeleteRefused,
  BriefNotFound,
  type BriefDeletePlan,
  type BriefDetailView,
  type BriefFileProblem,
  type BriefFolderView,
  type BriefRowView,
} from "@bit/contracts";
import {
  BRIEF_MOMENTS,
  briefBodyText,
  briefLabel,
  builtInBrief,
  defaultBriefRevision,
  isBriefMoment,
  storedBriefProblem,
} from "@bit/prompts";
import { Effect } from "effect";
import { join } from "node:path";

import type { FleetStore } from "../persistence/fleet";
import type { StoredBrief, StoredBriefSet } from "../persistence/briefSetStore";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import {
  defaultFolderOf,
  folderOf,
  isScanning,
  otherTargetsReading,
  refreshAgents,
  withScanLock,
} from "./agentSets";

type Fleet = FleetStore["Service"];
type Stores = TargetStores["Service"];

/**
 * One moment's row, from its stored copy (if any) and the files not offered.
 *
 * `sending` is what `briefTemplate` does with the stored body, asked of the same code
 * (`storedBriefProblem`): a stored body that no longer passes bit's rules is not sent, and
 * the row says so, with why (PC review 1, PC-5).
 */
export const briefRow = (
  moment: BriefRowView["moment"],
  record: StoredBrief | undefined,
  problems: readonly BriefFileProblem[],
): BriefRowView => {
  const storedProblem =
    record === undefined
      ? null
      : (storedBriefProblem(moment, record.body) ?? null);
  return briefRowOf(moment, record, problems, storedProblem);
};

const briefRowOf = (
  moment: BriefRowView["moment"],
  record: StoredBrief | undefined,
  problems: readonly BriefFileProblem[],
  storedProblem: string | null,
): BriefRowView => ({
  moment,
  label:
    record === undefined
      ? "builtin"
      : briefLabel({
          moment,
          textHash: record.textHash,
          seededRevision: record.seededRevision,
        }),
  file: record?.file ?? null,
  mark: record?.mark ?? null,
  state: record?.state ?? null,
  claimedBy: record?.claimedBy ?? [],
  loadedAt: record?.loadedAt ?? null,
  unknownVariables: record?.unknownVariables ?? [],
  notOffered: problems.filter(
    (problem) =>
      problem.moment === moment ||
      (problem.moment === null &&
        record !== undefined &&
        problem.file === record.file),
  ),
  sending:
    record === undefined || storedProblem !== null ? "builtin" : "stored",
  storedProblem,
});

/** Briefs' view of what the target holds (A10 B1). Reads no folder. */
export const briefViewOf = (
  targetId: string,
  folder: string,
  set: StoredBriefSet,
): BriefFolderView => {
  const records = new Map(set.briefs.map((brief) => [brief.moment, brief]));
  const briefs = BRIEF_MOMENTS.map((spec) =>
    briefRow(spec.id, records.get(spec.id), set.problems),
  );
  const seeded =
    set.seededAt !== undefined &&
    set.seededAt === set.loadedAt &&
    (set.seededCount ?? 0) > 0
      ? { count: set.seededCount ?? 0, at: set.seededAt }
      : null;
  return {
    targetId,
    folder,
    briefsFolder: join(folder, BRIEFS_SUBFOLDER),
    loadedAt: set.loadedAt ?? null,
    scanning: isScanning(targetId),
    seeded,
    summary: {
      new: briefs.filter((brief) => brief.mark === "new").length,
      changed: briefs.filter((brief) => brief.mark === "changed").length,
      fileMissing: briefs.filter((brief) => brief.state === "file_missing")
        .length,
      claimedTwice: briefs.filter((brief) => brief.state === "claimed_twice")
        .length,
      notOffered: set.problems.length,
    },
    briefs,
    problems: set.problems,
    error: set.error ?? null,
  };
};

const readSet = (fleet: Fleet, stores: Stores, targetId: string) =>
  Effect.gen(function* () {
    const set = yield* withTargetStore(stores, targetId, (store) =>
      store.briefSet(targetId),
    );
    const folder =
      set.folder !== "" ? set.folder : yield* defaultFolderOf(fleet, targetId);
    return { set, folder };
  });

/** Target settings › Briefs: every moment and what bit sends for it. Reads no folder. */
export const briefFolderView = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
) =>
  Effect.map(readSet(fleet, stores, targetId), ({ set, folder }) =>
    briefViewOf(targetId, folder, set),
  );

/** Refresh from Briefs: the one scan of both halves, answered as Briefs shows it. */
export const refreshBriefs = (fleet: Fleet, stores: Stores, targetId: string) =>
  Effect.flatMap(refreshAgents(fleet, stores, targetId), () =>
    briefFolderView(fleet, stores, targetId),
  );

const unknownMoment = (moment: string) =>
  new BriefNotFound({
    moment,
    detail: `'${moment}' is not one of bit's brief moments.`,
  });

/** The front matter's comment lines of a file's text, without `# `. */
const commentsOf = (text: string): readonly string[] =>
  (/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1] ?? "")
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith("#"))
    .map((line) => line.trimStart().replace(/^#\s?/, ""));

/** One brief, read-only (A10 B4): its stored copy and file, or bit's text when it has none. */
export const briefDetail = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  moment: string,
) =>
  Effect.gen(function* () {
    if (!isBriefMoment(moment)) return yield* unknownMoment(moment);
    const { set, folder } = yield* readSet(fleet, stores, targetId);
    const view = briefViewOf(targetId, folder, set);
    const record = set.briefs.find((brief) => brief.moment === moment);
    const row = view.briefs.find((brief) => brief.moment === moment);
    if (row === undefined) return yield* unknownMoment(moment);
    const spec = builtInBrief(moment);
    const current = defaultBriefRevision(moment);
    const newerDefault =
      record !== undefined &&
      spec !== undefined &&
      current !== undefined &&
      record.seededRevision !== null &&
      record.seededRevision !== current &&
      record.textHash !== current
        ? briefBodyText(spec.builtIn)
        : null;
    return {
      targetId,
      brief: row,
      path: record === undefined ? null : join(view.briefsFolder, record.file),
      comments: record === undefined ? [] : commentsOf(record.fileText),
      body: record?.body ?? null,
      newerDefault,
    } satisfies BriefDetailView;
  });

const noCopy = (moment: string) =>
  new BriefNotFound({
    moment,
    detail: `bit holds no stored copy of ${moment} for this target: it sends its own text, and there is nothing to delete.`,
  });

/** What deleting a brief's stored copy does (A10 B7). Changes nothing. */
export const briefDeletePlan = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  moment: string,
) =>
  Effect.gen(function* () {
    if (!isBriefMoment(moment)) return yield* unknownMoment(moment);
    const folder = yield* folderOf(fleet, stores, targetId);
    const record = yield* withTargetStore(stores, targetId, (store) =>
      store.briefRecord(targetId, moment),
    );
    if (record === undefined) return yield* noCopy(moment);
    const otherTargets = yield* otherTargetsReading(
      fleet,
      stores,
      targetId,
      folder,
    );
    return {
      moment,
      file: record.file,
      folder: join(folder, BRIEFS_SUBFOLDER),
      deletable: record.state === "file_missing",
      otherTargets,
    } satisfies BriefDeletePlan;
  });

/**
 * Deletes bit's stored copy of `moment` (A10 B7): only once its file is missing. The moment is
 * sent bit's own text from then on. bit never touches a file. Under the target's scan lock, so
 * a scan cannot write the record back in between.
 */
export const deleteBrief = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  moment: string,
) =>
  Effect.gen(function* () {
    if (!isBriefMoment(moment)) return yield* unknownMoment(moment);
    const folder = yield* folderOf(fleet, stores, targetId);
    const briefsFolder = join(folder, BRIEFS_SUBFOLDER);
    const outcome = yield* withScanLock(
      targetId,
      withTargetStore(stores, targetId, (store) =>
        store.deleteBriefRecord(targetId, moment),
      ),
    );
    if (outcome === undefined) return yield* noCopy(moment);
    if (!outcome.deleted)
      return yield* new BriefDeleteRefused({
        moment,
        detail: `${moment} is not deleted: ${outcome.record.file} is still in ${briefsFolder}, and bit never deletes a file. ${AGENT_DELETE_DISABLED_HINT}`,
      });
    yield* Effect.logInfo(
      "a brief's stored copy was deleted; bit sends its own text",
      { targetId, moment },
    );
    return yield* briefFolderView(fleet, stores, targetId);
  });
