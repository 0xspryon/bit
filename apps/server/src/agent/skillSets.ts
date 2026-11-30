/**
 * What bit holds of a target's skills, as a page reads it (findings loop F3): the records
 * and the last scan's summary — new, changed, gone, not offered. The folder itself is read
 * only by the scan (`skillScan.ts`), which `agentSets.ts` runs with the agents and the briefs.
 */
import { SKILLS_SUBFOLDER, type SkillFolderView } from "@bit/contracts";
import { Effect } from "effect";
import { join } from "node:path";

import type { FleetStore } from "../persistence/fleet";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import { folderOf, isScanning } from "./agentSets";

type Fleet = FleetStore["Service"];
type Stores = TargetStores["Service"];

/** What bit holds of a target's skills, and the last scan's summary. Reads no folder. */
export const skillFolderView = (
  fleet: Fleet,
  stores: Stores,
  targetId: string,
) =>
  Effect.gen(function* () {
    const set = yield* withTargetStore(stores, targetId, (store) =>
      store.skillSet(targetId),
    );
    const folder =
      set.folder !== "" ? set.folder : yield* folderOf(fleet, stores, targetId);
    return {
      targetId,
      skillsFolder: join(folder, SKILLS_SUBFOLDER),
      loadedAt: set.loadedAt ?? null,
      scanning: isScanning(targetId),
      summary: {
        new: set.skills.filter((skill) => skill.mark === "new").length,
        changed: set.skills.filter((skill) => skill.mark === "changed").length,
        gone: set.gone,
        notOffered: set.skills.filter((skill) => skill.problem !== null).length,
      },
      skills: set.skills.map((skill) => ({
        role: skill.role,
        folder: skill.folder,
        name: skill.name,
        description: skill.description,
        offered: skill.problem === null,
        problem: skill.problem,
        mark: skill.mark,
        fileText: skill.fileText,
        loadedAt: skill.loadedAt,
      })),
      error: set.error ?? null,
    } satisfies SkillFolderView;
  });
