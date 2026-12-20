/**
 * A target's agent definitions folder and the records bit holds from it (goal port slice F;
 * A10 T1–T8, bug-forge D): the scan, Target settings › Agents' reads, the read-only view of
 * one definition, and Delete.
 *
 * ## The scan
 *
 * **A scan is the only read of a folder**, and it runs 10 s after the server starts
 * ({@link scanEveryTargetsAgents}, from `main.ts`), when the operator presses Refresh, when a
 * new path is set, and once when a target is created — never in between. One scan, under the
 * target's own lock so a Refresh and the launch scan never interleave:
 *
 * 1. makes the folder if it is missing and its parent exists (a typo deep in a path is
 *    refused rather than built);
 * 2. writes the retired editor's edits out once, if migration `0016` left any;
 * 3. **seeds `agents/`** with bit's default definitions when it holds no `.md` file — on any
 *    scan, not only the first — and records which revision of each default it wrote. A
 *    folder that already holds definitions is given only a default this build added later
 *    (the triager, findings loop F4), once, where no file of that name is there and the
 *    target has no record of it; and a default whose file is still exactly what bit seeded
 *    (its hash is the recorded revision) is brought up to bit's newer default when that
 *    moved on (Follow-ups L, fui R1-n2) — a file the operator edited never is;
 * 4. reads every `.md` file in `agents/` (top-level files of the old layout are ignored);
 * 5. copies each definition into its record in one transaction (`writeAgentScan`):
 *    `new` and `changed` marks against the scan before, `claimed_twice` for one two files now
 *    claim, `file_not_offered` for one whose file is still there but broken or unreadable
 *    (listed under not offered with its reason), and `file_missing` only for one no file in
 *    the folder defines any more — all three keep running on their stored text, and only a
 *    missing one may be deleted. A file that now names another agent no longer defines this
 *    one, so its record is missing: the definition was renamed away.
 *
 * A folder that cannot be read keeps the records it had and says why; nothing is marked.
 *
 * ## Writes
 *
 * bit writes to the folder **only to seed it, or to bring a seeded file it finds unedited
 * up to its newer default**, and never deletes a file: Delete is offered
 * only once an agent's file is missing, so a folder several targets share is never touched by
 * another target's delete. Every filesystem step here runs outside any SQL transaction
 * (AGENTS.md): the files are written first, then the records.
 */
import {
  AGENTS_SUBFOLDER,
  AGENT_DELETE_DISABLED_HINT,
  AgentDeleteRefused,
  AgentFolderInvalid,
  AgentNotFound,
  type AgentDeletePlan,
  type AgentDetailView,
  type AgentFolderView,
  type AgentModelUse,
  type LoadedAgentView,
  type PromptTemplate,
} from "@bit/contracts";
import {
  BUILT_IN_AGENTS,
  agentLabel,
  agentTextHash,
  builtInAgent,
  defaultAgentRevision,
  isSeededAgentLine,
  seededAgentText,
  type AgentFileSpec,
} from "@bit/prompts";
import { builtInGoalSettings } from "@bit/contracts";
import { Clock, Effect, Semaphore } from "effect";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { readyForPickup, type FleetStore } from "../persistence/fleet";
import type {
  AgentUsageSnapshot,
  RetiredPromptEdit,
  StoredAgent,
  StoredAgentSet,
} from "../persistence/agentSetStore";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import {
  agentFileText,
  defaultAgentFolder,
  readAgentFolder,
  LATER_DEFAULT_NAMES,
  refreshSeededFiles,
  seedAgentFolder,
  seedLaterDefaults,
  topLevelMarkdown,
  writeNewAgentFiles,
  type FolderRead,
} from "./agentFiles";
import { planAgentDelete, usageOf } from "./agentUsage";
import { scanBriefFolder } from "./briefScan";
import { scanSkillFolder } from "./skillScan";

type Fleet = FleetStore["Service"];
type Stores = TargetStores["Service"];

/** How long after the server starts its one automatic scan runs (A10 T2). */
export const LAUNCH_SCAN_DELAY_MS = 10_000;

/**
 * Whether **this process holds** an import's session (`ScopeImporter.holds`): its scope,
 * credential and registration are live (bug-forge D fix 1, L2).
 *
 * An import session counts as using its importer — in Used by, and for a delete — only while
 * it is held. A row with no `ended_at` that this process does not hold was left open by a
 * crash (every close this process makes stamps the row): its authority went with the process
 * that held it, and a message to it opens a successor under a new import id. So it neither
 * blocks a delete nor is re-pointed, and like an ended session it keeps the agent name it ran
 * under. Where the caller has no importer (the launch scan, a new target), none is held.
 */
export type ImportHolds = (importId: string) => Effect.Effect<boolean>;
const holdsNone: ImportHolds = () => Effect.succeed(false);

/** The import ids of `snapshot`'s sessions that are open and held by this process. */
const heldImports = (snapshot: AgentUsageSnapshot, holds: ImportHolds) =>
  Effect.map(
    Effect.filter(
      snapshot.importSessions
        .filter((session) => !session.ended)
        .map((session) => session.importId),
      (id) => holds(id),
    ),
    (ids): ReadonlySet<string> => new Set(ids),
  );

/* ── One scan at a time per target ───────────────────────────────────────────── */

/**
 * The per-target lock, and which targets are scanning now (the view's `scanning`). In the
 * process, like the session registries: a scan is a few file reads and one transaction.
 */
const locks = new Map<string, Semaphore.Semaphore>();
const scanning = new Map<string, number>();
const lockOf = (targetId: string): Semaphore.Semaphore => {
  let lock = locks.get(targetId);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(targetId, lock);
  }
  return lock;
};

/** Whether a scan of the target's folder runs now (both pages' `scanning`). */
export const isScanning = (targetId: string): boolean => scanning.has(targetId);

/** Runs `effect` holding the target's scan lock, as a delete does (bug-forge E). */
export const withScanLock = <A, E, R>(
  targetId: string,
  effect: Effect.Effect<A, E, R>,
) => Semaphore.withPermit(lockOf(targetId))(effect);

/** Runs `effect` holding the target's lock, counted as a scan while it runs. */
const asScan = <A, E, R>(targetId: string, effect: Effect.Effect<A, E, R>) =>
  Semaphore.withPermit(lockOf(targetId))(
    Effect.acquireUseRelease(
      Effect.sync(() =>
        scanning.set(targetId, (scanning.get(targetId) ?? 0) + 1),
      ),
      () => effect,
      () =>
        Effect.sync(() => {
          const left = (scanning.get(targetId) ?? 1) - 1;
          if (left <= 0) scanning.delete(targetId);
          else scanning.set(targetId, left);
        }),
    ),
  );

/** The default folder of one registered target. */
export const defaultFolderOf = (fleet: Fleet, targetId: string) =>
  Effect.map(fleet.target(targetId), (row) =>
    defaultAgentFolder({
      workspacePath: row?.workspacePath,
      dataDirectory: fleet.paths.targetDirectory(targetId),
    }),
  );

/* ── Records and their views ─────────────────────────────────────────────────── */

const labelOf = (agent: StoredAgent) =>
  agentLabel({
    name: agent.name,
    textHash: agent.textHash ?? "",
    seededRevision: agent.seededRevision ?? undefined,
  });

/** One record as Target settings lists it. */
export const agentView = (
  agent: StoredAgent,
  snapshot: AgentUsageSnapshot,
  held: ReadonlySet<string>,
): LoadedAgentView => {
  const usage = usageOf(snapshot, agent, held);
  return {
    name: agent.name,
    role: agent.role,
    description: agent.description,
    file: agent.file,
    label: labelOf(agent),
    mark: agent.mark ?? null,
    state: agent.state ?? "loaded",
    claimedBy: agent.claimedBy ?? [],
    loadedAt: agent.loadedAt ?? 0,
    usedBy: usage.usedBy,
    usedByShort: usage.short,
  };
};

/** What Target settings shows of a target's folder and records. */
const viewOf = (
  targetId: string,
  defaultFolder: string,
  set: StoredAgentSet | undefined,
  snapshot: AgentUsageSnapshot,
  held: ReadonlySet<string>,
): AgentFolderView => {
  const folder =
    set === undefined || set.folder === "" ? defaultFolder : set.folder;
  const agents = (set?.agents ?? []).map((agent) =>
    agentView(agent, snapshot, held),
  );
  const seeded =
    set?.seededAt !== undefined &&
    set.seededAt === set.loadedAt &&
    (set.seededCount ?? 0) > 0
      ? { count: set.seededCount ?? 0, at: set.seededAt }
      : null;
  return {
    targetId,
    folder,
    defaultFolder,
    agentsFolder: join(folder, AGENTS_SUBFOLDER),
    loadedAt: set?.loadedAt ?? null,
    scanning: scanning.has(targetId),
    seeded,
    summary: {
      new: agents.filter((agent) => agent.mark === "new").length,
      changed: agents.filter((agent) => agent.mark === "changed").length,
      fileMissing: agents.filter((agent) => agent.state === "file_missing")
        .length,
      claimedTwice: agents.filter((agent) => agent.state === "claimed_twice")
        .length,
      notOffered: set?.problems.length ?? 0,
    },
    agents,
    problems: set?.problems ?? [],
    ignoredFiles: set?.ignoredFiles ?? [],
    error: set?.error ?? null,
  };
};

/** The target's view, read from its store: no folder is read. */
const readView = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    const defaultFolder = yield* defaultFolderOf(fleet, targetId);
    const { set, snapshot } = yield* withTargetStore(
      stores,
      targetId,
      (store) =>
        Effect.all({
          set: store.agentSet(targetId),
          snapshot: store.agentUsage(targetId),
        }),
    );
    const held = yield* heldImports(snapshot, holds);
    return viewOf(targetId, defaultFolder, set, snapshot, held);
  });

/** Target settings › Agents: the folder and the records bit holds. Reads no folder. */
export const agentFolderView = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  holds: ImportHolds = holdsNone,
) => readView(fleet, stores, targetId, holds);

/* ── The scan's pure part ────────────────────────────────────────────────────── */

/**
 * Every record a scan writes (this module's header, step 5), from the records held before
 * it and what it read. Pure, so a test can run it over any pair.
 *
 * `seededNow` holds the revision of each default this scan seeded into its file.
 */
export const reconcileScan = (input: {
  readonly previous: readonly StoredAgent[];
  readonly read: Extract<FolderRead, { _tag: "read" }>;
  readonly seededNow: ReadonlyMap<string, string>;
  readonly now: number;
}): readonly StoredAgent[] => {
  const { previous, read, seededNow, now } = input;
  const before = new Map(previous.map((agent) => [agent.name, agent]));
  const written: StoredAgent[] = [];
  const seen = new Set<string>();
  for (const agent of read.agents) {
    seen.add(agent.name);
    const prior = before.get(agent.name);
    const textHash = agentTextHash(agent.text);
    const priorHash = prior?.textHash ?? "";
    const changed =
      prior !== undefined &&
      (prior.role !== agent.role ||
        (priorHash !== "" && priorHash !== textHash) ||
        (priorHash === "" && prior.persona.trim() !== agent.persona.trim()));
    const textMoved = prior === undefined || changed || priorHash !== textHash;
    // A file another target seeded (a shared folder), still bit's text: adopt the revision,
    // so this target can tell later when bit's default moves on.
    const current = defaultAgentRevision(agent.name);
    // Also when its record holds an older revision: another target brought the file up to
    // date (Follow-ups L), and it is bit's text of today.
    const adopted =
      current !== undefined &&
      textHash === current &&
      agent.text.split(/\r?\n/).some(isSeededAgentLine)
        ? current
        : undefined;
    written.push({
      name: agent.name,
      role: agent.role,
      description: agent.description,
      persona: agent.persona,
      file: agent.file,
      fileText: agent.text,
      textHash,
      loadedAt: textMoved ? now : (prior?.loadedAt ?? now),
      firstSeenAt: prior?.firstSeenAt ?? now,
      mark: prior === undefined ? "new" : changed ? "changed" : null,
      state: "loaded",
      claimedBy: [],
      seededRevision:
        seededNow.get(agent.name) ?? adopted ?? prior?.seededRevision ?? null,
    });
  }
  // Files that are in the folder but offer no agent: broken, unreadable, or a duplicate.
  const notOffered = new Set(read.problems.map((problem) => problem.file));
  for (const prior of previous) {
    if (seen.has(prior.name)) continue;
    const claimed = read.claimed.get(prior.name);
    // Its file now names another agent, one claimed twice (bug-forge C3, D review 2 N-1):
    // it no longer defines this one, so this record's file is missing, not "not offered".
    const namesAnother = [...read.claimed].some(
      ([name, files]) => name !== prior.name && files.includes(prior.file),
    );
    written.push({
      ...prior,
      mark: null,
      // Only a file that is gone is missing (fix 1, M1): a record whose file is still there
      // but not offered keeps running on its stored text and cannot be deleted.
      state:
        claimed !== undefined
          ? "claimed_twice"
          : notOffered.has(prior.file) && !namesAnother
            ? "file_not_offered"
            : "file_missing",
      claimedBy: claimed ?? [],
    });
  }
  return written;
};

/* ── Seeding, and the retired editor's edits ─────────────────────────────────── */

/** A stored template's text parts, joined; the app's blocks are dropped. */
const templateText = (json: string | undefined): string | undefined => {
  if (json === undefined) return undefined;
  try {
    const parts = JSON.parse(json) as PromptTemplate;
    if (!Array.isArray(parts)) return undefined;
    return parts
      .map((part) => (part.kind === "text" ? part.text : ""))
      .join("\n")
      .trim();
  } catch {
    return undefined;
  }
};

const BUILT_IN_NAMES = new Set(BUILT_IN_AGENTS.map((agent) => agent.name));

/** The comment a file written from a retired edit carries, in its front matter. */
const retiredComment = (edit: RetiredPromptEdit, persona: string): string[] => [
  "Written by bit from the in-app editor (goal port slice F, migration 0016).",
  "Its text was the definition's whole opening message; bit's role protocol now follows",
  "this persona in the system prompt, and the task is read with bit_read_task.",
  ...(persona.includes("{{")
    ? ["Placeholders like {{ V.name }} are no longer filled: reword them."]
    : []),
  ...(edit.archived
    ? [
        "It was archived in the editor, so bit did not write it into the folder: save this",
        `block as ${edit.recordId}.md in the folder and Refresh to offer it again.`,
      ]
    : []),
];

/** What the retired edits of one target become: agent files, and one text file of the rest. */
const retiredFiles = (edits: readonly RetiredPromptEdit[]) => {
  const overrides = new Map<string, AgentFileSpec>();
  const customs: { file: string; text: string }[] = [];
  const rest: string[] = [];
  for (const edit of edits) {
    if (edit.kind === "brief") {
      rest.push(
        `## Brief '${edit.recordId}' (bit's briefs are code now; this edit is no longer sent)\n\n${templateText(edit.text) ?? edit.text ?? ""}`,
      );
      continue;
    }
    const opening = templateText(edit.opening);
    for (const [moment, json] of [
      ["follow-up", edit.followUp],
      ["resume", edit.resume],
    ] as const) {
      const text = templateText(json);
      if (text !== undefined)
        rest.push(
          `## '${edit.recordId}', ${moment} message (bit's messages are code now; this edit is no longer sent)\n\n${text}`,
        );
    }
    const builtIn = builtInAgent(edit.recordId);
    if (builtIn !== undefined) {
      if (opening !== undefined || edit.description !== undefined)
        overrides.set(builtIn.name, {
          ...builtIn,
          description: edit.description ?? builtIn.description,
          persona: opening ?? builtIn.persona,
        });
      continue;
    }
    const role = edit.role;
    if (role !== "worker" && role !== "challenger") {
      rest.push(
        `## '${edit.recordId}' (role ${role ?? "unknown"}): not written as an agent\n\n${opening ?? ""}`,
      );
      continue;
    }
    const base = BUILT_IN_AGENTS.find((agent) => agent.role === role);
    const persona = opening ?? base?.persona ?? "";
    const spec: AgentFileSpec = {
      name: edit.recordId,
      role,
      description: (edit.description ?? base?.description ?? edit.recordId)
        .replace(/\s+/g, " ")
        .trim(),
      persona,
    };
    const text = agentFileText(spec, retiredComment(edit, persona));
    // Archived in the editor: kept, as text nothing loads, so retiring it there stays
    // retired here (fix 1, F review L1). Restoring it is saving the block as a file.
    if (edit.archived) {
      rest.push(
        `## '${edit.recordId}' (${role}, archived in the editor): not written as an agent file\n\n${text}`,
      );
      continue;
    }
    customs.push({ file: `${edit.recordId}.md`, text });
  }
  return { overrides, customs, rest };
};

/** Why a folder cannot be used, or `undefined`: made when missing and its parent exists. */
const prepareFolder = (folder: string): string | undefined => {
  try {
    if (existsSync(folder))
      return statSync(folder).isDirectory()
        ? undefined
        : `'${folder}' is not a folder`;
    if (!existsSync(dirname(folder)))
      return `'${folder}' does not exist, and neither does the folder it would go in`;
    mkdirSync(folder);
    return undefined;
  } catch (cause) {
    return `'${folder}' could not be made (${(cause as { code?: string }).code ?? String(cause)})`;
  }
};

/**
 * One scan of `folder` for the target (this module's header): the agents half, then the
 * briefs half (`briefScan.ts`, bug-forge E), then the skills (`skillScan.ts`, findings loop
 * F3) — one Refresh reads all three, each on its own. Never fails for a folder it cannot
 * read: that is said in each view's `error`.
 */
const scanFolder = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  folder: string,
) =>
  Effect.gen(function* () {
    yield* scanAgentsFolder(fleet, stores, targetId, folder);
    const now = yield* Clock.currentTimeMillis;
    // The agents half made the folder when it could; what stops it stops both halves.
    const unusable = yield* Effect.sync(() => prepareFolder(folder));
    yield* scanBriefFolder(stores, targetId, folder, unusable, now);
    yield* scanSkillFolder(stores, targetId, folder, unusable, now);
  });

/** The agents half of one scan (this module's header, steps 1–5). */
const scanAgentsFolder = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  folder: string,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { previous, retired } = yield* withTargetStore(
      stores,
      targetId,
      (store) =>
        Effect.all({
          previous: store.agentSet(targetId),
          retired: Effect.map(store.retiredPromptEdits(), (rows) =>
            rows.filter((row) => row.targetId === targetId),
          ),
        }),
    );
    const agentsFolder = join(folder, AGENTS_SUBFOLDER);
    const keep = (detail: string) =>
      withTargetStore(stores, targetId, (store) =>
        store.writeAgentScan(
          {
            targetId,
            folder,
            loadedAt: previous?.loadedAt,
            problems: previous?.problems ?? [],
            error: detail,
            ignoredFiles: previous?.ignoredFiles ?? [],
          },
          [],
        ),
      );

    // 1–3: the folder, the retired edits, the seed — files first, then the records.
    const prepared = prepareFolder(folder);
    const files = yield* Effect.sync(() => {
      if (prepared !== undefined)
        return { _tag: "unusable" as const, detail: prepared };
      // A folder that is there but cannot be read is never seeded over: it keeps its list.
      if (existsSync(agentsFolder)) {
        const first = readAgentFolder(agentsFolder);
        if (first._tag === "unreadable")
          return { _tag: "unusable" as const, detail: first.detail };
      }
      try {
        const { overrides, customs, rest } = retiredFiles(retired);
        const seedFiles = BUILT_IN_AGENTS.map((agent) => {
          const override = overrides.get(agent.name);
          return {
            name: agent.name,
            file: `${agent.name}.md`,
            text:
              override === undefined
                ? seededAgentText(agent)
                : agentFileText(override, [
                    "Seeded by bit with this target's edit of the built-in from the in-app editor.",
                  ]),
            override: override !== undefined,
          };
        });
        const firstSeed = seedAgentFolder(agentsFolder, seedFiles);
        // A folder that already held definitions gets a default this build added later
        // (findings loop F4: the triager), once: only while the target has no record of
        // that name, and never over a file.
        const later =
          firstSeed.length > 0
            ? []
            : seedLaterDefaults(
                agentsFolder,
                seedFiles.filter(
                  (file) =>
                    LATER_DEFAULT_NAMES.includes(file.name) &&
                    !file.override &&
                    !(previous?.agents ?? []).some(
                      (agent) => agent.name === file.name,
                    ),
                ),
              );
        const seeded = [...firstSeed, ...later];
        // A default still exactly as bit seeded it, while bit's default has moved on: brought
        // up to date (Follow-ups L, fui R1-n2). One the operator edited is left as it is, and
        // keeps "bit's default changed" in its read-only view.
        const refreshing = new Map<string, string>();
        const refresh =
          firstSeed.length > 0
            ? { written: [], skipped: [] }
            : refreshSeededFiles(
                agentsFolder,
                (previous?.agents ?? []).flatMap((prior) => {
                  const agent = builtInAgent(prior.name);
                  const current = defaultAgentRevision(prior.name);
                  const seededAs = prior.seededRevision;
                  if (
                    agent === undefined ||
                    current === undefined ||
                    seededAs === null ||
                    seededAs === undefined ||
                    seededAs === current ||
                    (prior.state ?? "loaded") !== "loaded"
                  )
                    return [];
                  refreshing.set(prior.file, prior.name);
                  return [
                    {
                      file: prior.file,
                      text: seededAgentText(agent),
                      asSeeded: (text: string) =>
                        agentTextHash(text) === seededAs,
                    },
                  ];
                }),
              );
        const refreshed = refresh.written;
        const extra = [
          ...customs,
          // An edited built-in that could not be seeded (the folder held files already).
          ...(firstSeed.length === 0
            ? seedFiles.filter((file) => file.override)
            : []),
          ...(rest.length === 0
            ? []
            : [
                {
                  file: "retired-prompt-edits.txt",
                  text: `What this target's in-app prompt editor held that is no longer an agent file (goal port slice F). Nothing here is sent to an agent.\n\n${rest.join("\n\n")}\n`,
                },
              ]),
        ];
        const exported =
          retired.length === 0 || extra.length === 0
            ? []
            : writeNewAgentFiles(agentsFolder, extra);
        const seededNow = new Map<string, string>();
        for (const file of seedFiles)
          if (!file.override && seeded.includes(file.file)) {
            const revision = defaultAgentRevision(file.name);
            if (revision !== undefined) seededNow.set(file.name, revision);
          }
        for (const file of refreshed) {
          const name = refreshing.get(file);
          const revision =
            name === undefined ? undefined : defaultAgentRevision(name);
          if (name !== undefined && revision !== undefined)
            seededNow.set(name, revision);
        }
        return {
          _tag: "ok" as const,
          seeded,
          refreshed,
          refreshSkipped: refresh.skipped,
          seededNow,
          exported,
          read: readAgentFolder(agentsFolder),
          ignoredFiles: topLevelMarkdown(folder),
        };
      } catch (cause) {
        return {
          _tag: "unusable" as const,
          detail: `bit could not seed ${agentsFolder}: ${String(cause)}`,
        };
      }
    });
    if (files._tag === "unusable") {
      yield* keep(files.detail);
      yield* Effect.logWarning(
        "a target's agent definitions folder could not be used; the records loaded before stay",
        { targetId, folder, detail: files.detail },
      );
      return;
    }
    // A seeded default bit could not bring up to date stays as it was (Follow-ups M, ful
    // R1-L3); the rest of the scan goes on.
    for (const skipped of files.refreshSkipped)
      yield* Effect.logWarning(
        "a seeded agent file could not be brought up to bit's newer default; it is left as it was",
        { targetId, folder, file: skipped.file, detail: skipped.detail },
      );
    if (retired.length > 0)
      yield* withTargetStore(stores, targetId, (store) =>
        store.markRetiredWritten(targetId, now),
      );
    if (files.read._tag === "unreadable") {
      yield* keep(files.read.detail);
      yield* Effect.logWarning(
        "a target's agent definitions folder could not be read; the records loaded before stay",
        { targetId, folder, detail: files.read.detail },
      );
      return;
    }
    // 5: the records, in one transaction with the folder row.
    const records = reconcileScan({
      previous: previous?.agents ?? [],
      read: files.read,
      seededNow: files.seededNow,
      now,
    });
    yield* withTargetStore(stores, targetId, (store) =>
      store.writeAgentScan(
        {
          targetId,
          folder,
          loadedAt: now,
          problems: files.read._tag === "read" ? files.read.problems : [],
          error: undefined,
          seededAt: files.seeded.length > 0 ? now : undefined,
          seededCount:
            files.seeded.length > 0 ? files.seeded.length : undefined,
          ignoredFiles: files.ignoredFiles,
        },
        records,
      ),
    );
    yield* Effect.logInfo("a target's agent definitions were scanned", {
      targetId,
      folder,
      agents: records.length,
      problems: files.read.problems.length,
      seeded: files.seeded,
      broughtUpToDate: files.refreshed,
      retiredWritten: files.exported,
    });
  });

/** The folder a target reads: its setting, or its default folder before it has one. */
export const folderOf = (fleet: Fleet, stores: Stores, targetId: string) =>
  Effect.gen(function* () {
    const set = yield* withTargetStore(stores, targetId, (store) =>
      store.agentSet(targetId),
    );
    return set !== undefined && set.folder !== ""
      ? set.folder
      : yield* defaultFolderOf(fleet, targetId);
  });

/** Refresh (and the launch scan, and a new target): scans the target's folder. */
export const refreshAgents = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    yield* asScan(
      targetId,
      Effect.flatMap(folderOf(fleet, stores, targetId), (folder) =>
        scanFolder(fleet, stores, targetId, folder),
      ),
    );
    return yield* readView(fleet, stores, targetId, holds);
  });

/**
 * A typed folder as bit stores and shows it (fix 1, N3): surrounding spaces and trailing
 * slashes gone, and `.`/`..` segments and doubled slashes resolved, so the setting reads as
 * the folder it is. Not made absolute: a relative path is refused, not guessed at.
 */
export const normaliseFolder = (folder: string): string => {
  const trimmed = folder.trim();
  return isAbsolute(trimmed) ? resolve(trimmed) : trimmed;
};

/** Points the target at another folder and scans it, as Refresh does. */
export const setAgentFolder = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  folder: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    const trimmed = normaliseFolder(folder);
    if (!isAbsolute(trimmed))
      return yield* new AgentFolderInvalid({
        detail: `'${trimmed}' is not an absolute path: give the folder's whole path, starting with /`,
      });
    if (!existsSync(trimmed) && !existsSync(dirname(trimmed)))
      return yield* new AgentFolderInvalid({
        detail: `'${trimmed}' does not exist, and neither does the folder it would go in. Make the folder, or check the path.`,
      });
    if (existsSync(trimmed) && !statSync(trimmed).isDirectory())
      return yield* new AgentFolderInvalid({
        detail: `'${trimmed}' is a file, not a folder.`,
      });
    yield* asScan(targetId, scanFolder(fleet, stores, targetId, trimmed));
    return yield* readView(fleet, stores, targetId, holds);
  });

/**
 * A new target's agents (A10 decision): its default folder filled in, seeded and scanned at
 * creation, so it works with no setup.
 */
export const initialiseAgents = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
) => Effect.asVoid(refreshAgents(fleet, stores, targetId));

/**
 * The launch scan (A10 T2): every target's folder, {@link LAUNCH_SCAN_DELAY_MS} after the
 * server starts. One target's failure is logged and skipped.
 *
 * A target that is not ready — its folder missing, its migration failed — is passed by
 * ({@link readyForPickup}), as the start-up pickups pass it (er fix 1, M2): the UI already
 * calls it unavailable, and trying it logged an Error, so a report, at every start.
 */
export const scanEveryTargetsAgents = (fleet: Fleet, stores: Stores) =>
  Effect.gen(function* () {
    const targets = yield* fleet.targets();
    yield* Effect.forEach(
      targets.filter((target) => target.archivedAt === undefined),
      (target) =>
        Effect.flatMap(readyForPickup(fleet, target.targetId), (ready) =>
          ready ? refreshAgents(fleet, stores, target.targetId) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              "a target's agent definitions could not be scanned; it keeps the records it holds",
              { targetId: target.targetId, cause },
            ),
          ),
        ),
      { discard: true },
    );
  });

export const isBuiltInAgentName = (name: string): boolean =>
  BUILT_IN_NAMES.has(name);

/* ── One definition, and Delete ──────────────────────────────────────────────── */

const notFound = (name: string) =>
  new AgentNotFound({
    agentName: name,
    detail: `bit holds no agent named '${name}' for this target.`,
  });

/** The read-only view of one definition (A10 T5). */
export const agentDetail = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  name: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    const view = yield* readView(fleet, stores, targetId, holds);
    const { set, snapshot } = yield* withTargetStore(
      stores,
      targetId,
      (store) =>
        Effect.all({
          set: store.agentSet(targetId),
          snapshot: store.agentUsage(targetId),
        }),
    );
    const agent = set?.agents.find((each) => each.name === name);
    if (agent === undefined) return yield* notFound(name);
    const text = agent.fileText ?? "";
    const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1] ?? "";
    const comments = front
      .split(/\r?\n/)
      .filter((line) => line.trimStart().startsWith("#"))
      .map((line) => line.trimStart().replace(/^#\s?/, ""));
    const builtIn = builtInAgent(name);
    const current = defaultAgentRevision(name);
    const newerDefault =
      builtIn !== undefined &&
      current !== undefined &&
      agent.seededRevision !== null &&
      agent.seededRevision !== undefined &&
      agent.seededRevision !== current &&
      agent.textHash !== current
        ? builtIn.persona
        : null;
    const models: AgentModelUse[] = [];
    const defaults = snapshot.defaults?.settings ?? builtInGoalSettings();
    const pillsOf = (
      settings: typeof defaults,
    ): readonly (typeof defaults.defaultWorker.pill)[] => [
      ...settings.plannerChain
        .filter((each) => each.definitionId === name)
        .map((each) => each.pill),
      ...(settings.defaultWorker.definitionId === name
        ? [settings.defaultWorker.pill]
        : []),
    ];
    for (const pill of pillsOf(defaults))
      models.push({ where: "Goal defaults", ...pill });
    for (const goal of snapshot.goals)
      for (const pill of pillsOf(goal.settings))
        models.push({ where: goal.title, ...pill });
    if (agent.role === "goal")
      models.push({
        where: "Goal defaults · goal agent",
        ...defaults.goalAgent,
      });
    const shown = view.agents.find((each) => each.name === name);
    if (shown === undefined) return yield* notFound(name);
    return {
      targetId,
      agent: shown,
      path: join(view.agentsFolder, agent.file),
      comments,
      body: agent.persona,
      newerDefault,
      models,
    } satisfies AgentDetailView;
  });

/** A folder as a comparable key: its real path when it exists, else the path resolved. */
const folderKey = (folder: string): string => {
  try {
    return realpathSync(folder);
  } catch {
    return resolve(folder);
  }
};

/**
 * The names of the other targets whose folder setting is `folder` (A10 T7b): they read the
 * same files, so they show a missing file as missing too, and each deletes its own copy.
 * One target whose store cannot be read is left out rather than failing the plan.
 */
export const otherTargetsReading = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  folder: string,
) =>
  Effect.gen(function* () {
    const key = folderKey(folder);
    const targets = (yield* fleet.targets()).filter(
      (target) =>
        target.targetId !== targetId && target.archivedAt === undefined,
    );
    const names = yield* Effect.forEach(targets, (target) =>
      folderOf(fleet, stores, target.targetId).pipe(
        Effect.map((other) => (folderKey(other) === key ? [target.name] : [])),
        Effect.orElseSucceed(() => []),
      ),
    );
    return names.flat().sort((a, b) => a.localeCompare(b));
  });

/** What deleting `name` would do (A10 T7b). Changes nothing. */
export const agentDeletePlan = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  name: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    const folder = yield* folderOf(fleet, stores, targetId);
    const snapshot = yield* withTargetStore(stores, targetId, (store) =>
      store.agentUsage(targetId),
    );
    const agent = snapshot.records.find((each) => each.name === name);
    if (agent === undefined) return yield* notFound(name);
    const held = yield* heldImports(snapshot, holds);
    const otherTargets = yield* otherTargetsReading(
      fleet,
      stores,
      targetId,
      folder,
    );
    return planAgentDelete(snapshot, agent, {
      folder: join(folder, AGENTS_SUBFOLDER),
      held,
      otherTargets,
    }).plan;
  });

/**
 * Deletes `name` (A10 T7b): only once its file is missing, and only when every setting that
 * must have an agent of its role has a fallback. One transaction removes the record and
 * rewrites every setting; bit never touches a file. Under the target's scan lock, so a scan
 * cannot write the record back in between.
 */
export const deleteAgent = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  name: string,
  holds: ImportHolds = holdsNone,
) =>
  Effect.gen(function* () {
    const folder = yield* folderOf(fleet, stores, targetId);
    const agentsFolder = join(folder, AGENTS_SUBFOLDER);
    // Which open import sessions this process holds, asked before the transaction: a
    // session opened in between is not held yet, keeps its agent's name and runs on the
    // system prompt it opened with (`ImportHolds`).
    const before = yield* withTargetStore(stores, targetId, (store) =>
      store.agentUsage(targetId),
    );
    const held = yield* heldImports(before, holds);
    const decision = yield* Semaphore.withPermit(lockOf(targetId))(
      withTargetStore(stores, targetId, (store) =>
        store.deleteAgentRecord<AgentDeletePlan>(
          targetId,
          name,
          (snapshot, agent) =>
            planAgentDelete(snapshot, agent, {
              folder: agentsFolder,
              held,
              otherTargets: [],
            }).decision,
        ),
      ),
    );
    if (decision === undefined) return yield* notFound(name);
    if (decision._tag === "refused") {
      const plan = decision.refusal;
      return yield* new AgentDeleteRefused({
        agentName: name,
        detail: !plan.deletable
          ? `${name} is not deleted: ${plan.file} is still in ${agentsFolder}, and bit never deletes a file. ${AGENT_DELETE_DISABLED_HINT}`
          : `Can't delete ${name}. ${plan.refusal?.reason ?? ""} ${(plan.refusal?.places ?? []).map((place) => `${place.where}: ${place.what}`).join(" ")}`.trim(),
      });
    }
    yield* Effect.logInfo("an agent definition was deleted", {
      targetId,
      name,
    });
    return yield* readView(fleet, stores, targetId, holds);
  });
