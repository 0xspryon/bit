/**
 * The briefs half of a scan (A10 B1–B3, B6; bug-forge E): seed `briefs/` when it has no `.md`
 * file, read it, and copy each brief into its record. Run by `agentSets.ts`' scan, under the
 * target's scan lock, right after the agents half — **one Refresh reads both** — and on its
 * own terms: `agents/` and `briefs/` are seeded and read independently, so either may be
 * broken while the other loads.
 *
 * Every filesystem step runs before the one transaction that writes the records (AGENTS.md).
 */
import { BRIEFS_SUBFOLDER, SEEDED_COMMENT } from "@bit/contracts";
import {
  BRIEF_MOMENTS,
  briefFileName,
  briefTextHash,
  defaultBriefRevision,
  seededBriefText,
} from "@bit/prompts";
import { Effect } from "effect";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { StoredBrief } from "../persistence/briefSetStore";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import { seedAgentFolder } from "./agentFiles";
import { readBriefFolder, type BriefFolderRead } from "./briefFiles";

type Stores = TargetStores["Service"];

const SEEDED_LINE = `# ${SEEDED_COMMENT}`;

/**
 * Every record a scan of `briefs/` writes, from the records held before it and what it read.
 * Pure, so a test can run it over any pair.
 *
 * - A moment one usable file names: its record takes the file's body (marked `new` the first
 *   time, `changed` when its text differs from the stored copy).
 * - A moment with a stored copy and no usable file: `claimed_twice` when two files name it,
 *   `file_not_offered` when a file naming it — or its own file — is there but not offered,
 *   else `file_missing`. All three keep their stored text, which bit still sends.
 */
export const reconcileBriefScan = (input: {
  readonly previous: readonly StoredBrief[];
  readonly read: Extract<BriefFolderRead, { _tag: "read" }>;
  readonly seededNow: ReadonlyMap<string, string>;
  readonly now: number;
}): readonly StoredBrief[] => {
  const { previous, read, seededNow, now } = input;
  const before = new Map(previous.map((brief) => [brief.moment, brief]));
  const written: StoredBrief[] = [];
  const seen = new Set<string>();
  for (const brief of read.briefs) {
    seen.add(brief.moment);
    const prior = before.get(brief.moment);
    const textHash = briefTextHash(brief.text);
    const changed = prior !== undefined && prior.textHash !== textHash;
    // A file another target seeded (a shared folder), still bit's text: adopt the revision,
    // so this target can tell later when bit's text moves on.
    const current = defaultBriefRevision(brief.moment);
    const adopted =
      current !== undefined &&
      textHash === current &&
      brief.text.split(/\r?\n/).some((line) => line.trim() === SEEDED_LINE)
        ? current
        : undefined;
    written.push({
      moment: brief.moment,
      body: brief.body,
      file: brief.file,
      fileText: brief.text,
      textHash,
      loadedAt: prior === undefined || changed ? now : prior.loadedAt,
      firstSeenAt: prior?.firstSeenAt ?? now,
      mark: prior === undefined ? "new" : changed ? "changed" : null,
      state: "loaded",
      claimedBy: [],
      seededRevision:
        seededNow.get(brief.moment) ?? prior?.seededRevision ?? adopted ?? null,
      unknownVariables: brief.unknownVariables,
    });
  }
  for (const prior of previous) {
    if (seen.has(prior.moment)) continue;
    const claimed = read.claimed.get(prior.moment);
    const notOffered = read.problems.some(
      (problem) =>
        problem.moment === prior.moment ||
        (problem.moment === null && problem.file === prior.file),
    );
    written.push({
      ...prior,
      mark: null,
      state:
        claimed !== undefined
          ? "claimed_twice"
          : notOffered
            ? "file_not_offered"
            : "file_missing",
      claimedBy: claimed ?? [],
    });
  }
  return written;
};

/** The files bit seeds `briefs/` with: one per moment, bit's text. */
const SEED_FILES = BRIEF_MOMENTS.map((spec) => ({
  moment: spec.id,
  file: briefFileName(spec.id),
  text: seededBriefText(spec),
}));

/**
 * The briefs half of one scan of `folder` (the agent definitions folder). `unusable` is why
 * the folder itself could not be used, when the agents half found that: nothing is read and
 * the stored texts stay. Never fails for a folder it cannot read: that is said in the row.
 */
export const scanBriefFolder = (
  stores: Stores,
  targetId: string,
  folder: string,
  unusable: string | undefined,
  now: number,
) =>
  Effect.gen(function* () {
    const previous = yield* withTargetStore(stores, targetId, (store) =>
      store.briefSet(targetId),
    );
    const briefsFolder = join(folder, BRIEFS_SUBFOLDER);
    const keep = (detail: string) =>
      withTargetStore(stores, targetId, (store) =>
        store.writeBriefScan(
          {
            targetId,
            folder,
            loadedAt: previous.loadedAt,
            problems: previous.problems,
            error: detail,
          },
          [],
        ),
      );
    if (unusable !== undefined) {
      yield* keep(unusable);
      return;
    }
    // Files first: make `briefs/` beside `agents/`, seed it when it holds no `.md` file.
    const files = yield* Effect.sync(() => {
      try {
        if (existsSync(briefsFolder)) {
          if (!statSync(briefsFolder).isDirectory())
            return {
              _tag: "unusable" as const,
              detail: `'${briefsFolder}' is not a folder`,
            };
          // A folder that is there but cannot be read is never seeded over.
          const first = readBriefFolder(briefsFolder);
          if (first._tag === "unreadable")
            return { _tag: "unusable" as const, detail: first.detail };
        } else mkdirSync(briefsFolder);
        const seeded = seedAgentFolder(briefsFolder, SEED_FILES);
        const seededNow = new Map<string, string>();
        for (const seed of SEED_FILES)
          if (seeded.includes(seed.file)) {
            const revision = defaultBriefRevision(seed.moment);
            if (revision !== undefined) seededNow.set(seed.moment, revision);
          }
        return {
          _tag: "ok" as const,
          seeded,
          seededNow,
          read: readBriefFolder(briefsFolder),
        };
      } catch (cause) {
        return {
          _tag: "unusable" as const,
          detail: `bit could not seed ${briefsFolder}: ${String(cause)}`,
        };
      }
    });
    if (files._tag === "unusable") {
      yield* keep(files.detail);
      yield* Effect.logWarning(
        "a target's briefs folder could not be used; the briefs loaded before stay",
        { targetId, folder: briefsFolder, detail: files.detail },
      );
      return;
    }
    if (files.read._tag === "unreadable") {
      yield* keep(files.read.detail);
      return;
    }
    const records = reconcileBriefScan({
      previous: previous.briefs,
      read: files.read,
      seededNow: files.seededNow,
      now,
    });
    yield* withTargetStore(stores, targetId, (store) =>
      store.writeBriefScan(
        {
          targetId,
          folder,
          loadedAt: now,
          problems: files.read._tag === "read" ? files.read.problems : [],
          error: undefined,
          seededAt: files.seeded.length > 0 ? now : undefined,
          seededCount:
            files.seeded.length > 0 ? files.seeded.length : undefined,
        },
        records,
      ),
    );
    yield* Effect.logInfo("a target's briefs were scanned", {
      targetId,
      folder: briefsFolder,
      briefs: records.length,
      problems: files.read.problems.length,
      seeded: files.seeded,
    });
  });
