/**
 * A target's agent definitions folder and the set bit last loaded from it (goal port slice
 * F): Target settings › Agents' reads and writes, the seeding of a new target's folder, and
 * the startup step that writes the retired editor's edits out as files.
 *
 * **Refresh is the only read** of a folder ({@link refreshAgents}, and {@link setAgentFolder},
 * which loads the new path the same way). What it found is stored whole in the target's
 * `agent_sets` row, and every session starts from that row — so an agent editing files in
 * the folder changes nothing until the operator presses Refresh. A folder that cannot be read
 * keeps the last loaded set and records why, which Target settings shows beside the field.
 *
 * **Seeding** happens only when bit makes the folder: the default
 * `<workspace>/agent_definitions/` (or `<data>/targets/<id>/agent_definitions/` for a target
 * with no workspace), with bit's built-in agents. A folder that already exists is the
 * operator's, and nothing is written into it — except, once, the edits the retired editor
 * left, under names that never replace a file.
 *
 * Every filesystem step here runs outside any SQL transaction (AGENTS.md): the files are
 * written first, then the row.
 */
import {
  AgentFolderInvalid,
  type AgentFolderView,
  type PromptTemplate,
} from "@bit/contracts";
import { BUILT_IN_AGENTS, type AgentFileSpec } from "@bit/prompts";
import { Effect } from "effect";
import { isAbsolute } from "node:path";

import type { FleetStore } from "../persistence/fleet";
import type { StoredAgentSet } from "../persistence/agentSetStore";
import type { RetiredPromptEdit } from "../persistence/agentSetStore";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import {
  agentFileText,
  defaultAgentFolder,
  readAgentFolder,
  seedAgentFolder,
  writeNewAgentFiles,
} from "./agentFiles";

type Fleet = FleetStore["Service"];
type Stores = TargetStores["Service"];

/** The default folder of one registered target. */
const defaultFolderOf = (fleet: Fleet, targetId: string) =>
  Effect.map(fleet.target(targetId), (row) =>
    defaultAgentFolder({
      workspacePath: row?.workspacePath,
      dataDirectory: fleet.paths.targetDirectory(targetId),
    }),
  );

/** What Target settings shows of a set. */
const viewOf = (
  targetId: string,
  defaultFolder: string,
  set: StoredAgentSet | undefined,
): AgentFolderView => ({
  targetId,
  folder: set?.folder ?? defaultFolder,
  defaultFolder,
  loadedAt: set?.loadedAt ?? null,
  agents: (set?.agents ?? []).map((agent) => ({
    name: agent.name,
    role: agent.role,
    description: agent.description,
    file: agent.file,
  })),
  problems: set?.problems ?? [],
  error: set?.error ?? null,
});

/** Reads `folder` and stores what it found; an unreadable folder keeps the last set. */
const load = (
  stores: Stores,
  targetId: string,
  folder: string,
  previous: StoredAgentSet | undefined,
) =>
  withTargetStore(stores, targetId, (store) =>
    Effect.gen(function* () {
      const read = readAgentFolder(folder);
      const next: StoredAgentSet =
        read._tag === "read"
          ? {
              targetId,
              folder,
              loadedAt: Date.now(),
              agents: read.agents,
              problems: read.problems,
              error: undefined,
            }
          : {
              targetId,
              folder,
              loadedAt: previous?.loadedAt,
              agents: previous?.agents ?? [],
              problems: previous?.problems ?? [],
              error: `${read.detail}. The agents below are the set loaded before.`,
            };
      yield* store.saveAgentSet(next);
      yield* Effect.logInfo(
        read._tag === "read"
          ? "a target's agent definitions were loaded"
          : "a target's agent definitions folder could not be read; the last loaded set stays",
        {
          targetId,
          folder,
          agents: next.agents.length,
          problems: next.problems.length,
          ...(read._tag === "read" ? {} : { detail: read.detail }),
        },
      );
      return next;
    }),
  );

/** Target settings › Agents: the folder and the set last loaded. Reads no folder. */
export const agentFolderView = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
) =>
  Effect.gen(function* () {
    const defaultFolder = yield* defaultFolderOf(fleet, targetId);
    const set = yield* withTargetStore(stores, targetId, (store) =>
      store.agentSet(targetId),
    );
    return viewOf(targetId, defaultFolder, set);
  });

/** Refresh: reads the target's folder again. */
export const refreshAgents = (fleet: Fleet, stores: Stores, targetId: string) =>
  Effect.gen(function* () {
    const defaultFolder = yield* defaultFolderOf(fleet, targetId);
    const previous = yield* withTargetStore(stores, targetId, (store) =>
      store.agentSet(targetId),
    );
    const next = yield* load(
      stores,
      targetId,
      previous?.folder ?? defaultFolder,
      previous,
    );
    return viewOf(targetId, defaultFolder, next);
  });

/** Points the target at another folder and loads it, as Refresh does. */
export const setAgentFolder = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
  folder: string,
) =>
  Effect.gen(function* () {
    const trimmed = folder.trim();
    if (!isAbsolute(trimmed))
      return yield* new AgentFolderInvalid({
        detail: `'${trimmed}' is not an absolute path: give the folder's whole path, starting with /`,
      });
    const defaultFolder = yield* defaultFolderOf(fleet, targetId);
    const previous = yield* withTargetStore(stores, targetId, (store) =>
      store.agentSet(targetId),
    );
    const next = yield* load(stores, targetId, trimmed, previous);
    return viewOf(targetId, defaultFolder, next);
  });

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
    const builtIn = BUILT_IN_AGENTS.find(
      (agent) => agent.name === edit.recordId,
    );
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

/**
 * Gives one target its agents if it has none yet, and writes out the retired editor's edits
 * once: seeds the default folder when bit makes it (with an edited built-in's text in its
 * file), writes custom definitions as files and every other edit — an **archived** custom
 * definition's file text included, so it is not offered again — into
 * `retired-prompt-edits.txt` there — never over an existing file — stamps the edits
 * written, and loads the folder. A target that already has a set and nothing retired is
 * left alone. Run at a target's creation and, for every target, at startup.
 */
export const initialiseAgents = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
) =>
  Effect.gen(function* () {
    const { set, retired } = yield* withTargetStore(stores, targetId, (store) =>
      Effect.all({
        set: store.agentSet(targetId),
        retired: Effect.map(store.retiredPromptEdits(), (rows) =>
          rows.filter((row) => row.targetId === targetId),
        ),
      }),
    );
    if (set !== undefined && retired.length === 0) return;
    const folder = yield* defaultFolderOf(fleet, targetId);
    const { overrides, customs, rest } = retiredFiles(retired);
    const seedFiles = BUILT_IN_AGENTS.map((agent) => ({
      file: `${agent.name}.md`,
      text: agentFileText(
        overrides.get(agent.name) ?? agent,
        overrides.has(agent.name)
          ? [
              "Seeded by bit with this target's edit of the built-in from the in-app editor.",
            ]
          : ["Seeded by bit. This file is yours: bit never writes it again."],
      ),
    }));
    const written = yield* Effect.try({
      try: () => {
        const seeded =
          set === undefined ? seedAgentFolder(folder, seedFiles) : "exists";
        const extra = [
          ...customs,
          // An edited built-in that could not be seeded (the folder was there already).
          ...(seeded === "exists"
            ? seedFiles.filter((file) =>
                overrides.has(file.file.replace(/\.md$/, "")),
              )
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
        return {
          seeded,
          extra: extra.length === 0 ? [] : writeNewAgentFiles(folder, extra),
        };
      },
      catch: (cause) =>
        new AgentFolderInvalid({
          detail: `bit could not write the agent definitions folder ${folder}: ${String(cause)}`,
        }),
    });
    if (retired.length > 0)
      yield* withTargetStore(stores, targetId, (store) =>
        store.markRetiredWritten(targetId, Date.now()),
      );
    yield* Effect.logInfo("a target's agent definitions folder was prepared", {
      targetId,
      folder,
      seeded: written.seeded,
      retiredWritten: written.extra,
    });
    if (set === undefined) yield* load(stores, targetId, folder, undefined);
    else if (written.extra.length > 0)
      yield* Effect.logWarning(
        "the retired editor's edits were written into this target's default agent folder; it reads another folder, so they are not loaded until it is pointed there",
        { targetId, folder, current: set.folder },
      );
  });

/** Every target's {@link initialiseAgents}, at startup. One target's failure is logged and skipped. */
export const initialiseEveryTargetsAgents = (fleet: Fleet, stores: Stores) =>
  Effect.gen(function* () {
    const targets = yield* fleet.targets();
    yield* Effect.forEach(
      targets.filter((target) => target.archivedAt === undefined),
      (target) =>
        initialiseAgents(fleet, stores, target.targetId).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              "a target's agent definitions could not be prepared; its sessions are refused by name until its folder is loaded",
              { targetId: target.targetId, cause },
            ),
          ),
        ),
      { discard: true },
    );
  });

export const isBuiltInAgentName = (name: string): boolean =>
  BUILT_IN_NAMES.has(name);
