/**
 * The skills third of a scan, and what bit holds from it (findings loop F3).
 *
 * Run by `agentSets.ts`' scan under the target's scan lock, after the agents and the briefs —
 * **one Refresh reads all three** — and on its own terms: `skills/` may be broken while the
 * other two load. Unlike them it has no stored copy to fall back on:
 *
 * - **The records are the last scan.** Each scan replaces the target's skill records with
 *   what it read. A skill bit can use is offered; any other is kept as *not offered* with its
 *   reason; one whose folder is gone leaves the records, counted as `gone` in the scan's
 *   summary. No "file missing" state, no Delete and no Event-log entry (operator, 2026-11-30).
 * - **bit never writes a skill.** It makes `skills/planner/` and `skills/worker/` when they
 *   are missing, and nothing else: no seeding, no edits, no deletes.
 * - **A folder that cannot be read keeps the records it had** and says why.
 *
 * Every filesystem step runs before the one transaction that writes the records (AGENTS.md).
 * What a session is handed is decided at its start, from these records
 * (`skills/sessionSkills.ts`); what a page shows of them is `skillSets.ts`.
 */
import { SKILLS_SUBFOLDER, SKILL_ROLES } from "@bit/contracts";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { StoredSkill } from "../persistence/skillSetStore";
import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import { BIT_SKILLS } from "../skills/catalogue";
import { readSkillFolder, type ReadSkill } from "./skillFiles";

type Stores = TargetStores["Service"];

/** The names bit's own skills use: an operator's skill may not take one. */
const BUNDLED_NAMES: ReadonlySet<string> = new Set(
  BIT_SKILLS.map((skill) => skill.name),
);

const keyOf = (skill: { readonly role: string; readonly folder: string }) =>
  `${skill.role}/${skill.folder}`;

/**
 * The records a scan writes, from the records held before it and what it read, and how many
 * skills left. Pure, so a test can run it over any pair.
 *
 * A folder the scan before did not hold is `new`; one whose file text or standing (offered,
 * or why not) differs is `changed`; a mark lasts until the next scan.
 */
export const reconcileSkillScan = (input: {
  readonly previous: readonly StoredSkill[];
  readonly read: readonly ReadSkill[];
  readonly now: number;
}): { readonly skills: readonly StoredSkill[]; readonly gone: number } => {
  const before = new Map(input.previous.map((skill) => [keyOf(skill), skill]));
  const skills = input.read.map((skill): StoredSkill => {
    const prior = before.get(keyOf(skill));
    const changed =
      prior !== undefined &&
      (prior.fileText !== skill.text || prior.problem !== skill.problem);
    return {
      role: skill.role,
      folder: skill.folder,
      name: skill.name,
      description: skill.description,
      body: skill.body,
      fileText: skill.text,
      problem: skill.problem,
      mark: prior === undefined ? "new" : changed ? "changed" : null,
      loadedAt: prior === undefined || changed ? input.now : prior.loadedAt,
    };
  });
  const found = new Set(skills.map(keyOf));
  return {
    skills,
    gone: input.previous.filter((skill) => !found.has(keyOf(skill))).length,
  };
};

/**
 * The skills third of one scan of `folder` (the agent definitions folder). `unusable` is why
 * the folder itself could not be used, when the agents half found that. Never fails for a
 * folder it cannot read: that is said in the view's `error`.
 */
export const scanSkillFolder = (
  stores: Stores,
  targetId: string,
  folder: string,
  unusable: string | undefined,
  now: number,
) =>
  Effect.gen(function* () {
    const skillsFolder = join(folder, SKILLS_SUBFOLDER);
    const keep = (detail: string) =>
      withTargetStore(stores, targetId, (store) =>
        store.keepSkillScan(targetId, folder, detail),
      );
    if (unusable !== undefined) {
      yield* keep(unusable);
      return;
    }
    // Files first: the two empty folders, then the read. Nothing else is ever written.
    const read = yield* Effect.sync(() => {
      try {
        for (const role of SKILL_ROLES)
          mkdirSync(join(skillsFolder, role), { recursive: true });
      } catch (cause) {
        return {
          _tag: "unreadable" as const,
          detail: `bit could not make ${skillsFolder}: ${String(cause)}`,
        };
      }
      return readSkillFolder(skillsFolder, BUNDLED_NAMES);
    });
    if (read._tag === "unreadable") {
      yield* keep(read.detail);
      yield* Effect.logWarning(
        "a target's skills folder could not be read; the skills loaded before stay",
        { targetId, folder: skillsFolder, detail: read.detail },
      );
      return;
    }
    const previous = yield* withTargetStore(stores, targetId, (store) =>
      store.skillSet(targetId),
    );
    const { skills, gone } = reconcileSkillScan({
      previous: previous.skills,
      read: read.skills,
      now,
    });
    yield* withTargetStore(stores, targetId, (store) =>
      store.writeSkillScan({ targetId, folder, loadedAt: now, gone }, skills),
    );
    yield* Effect.logInfo("a target's skills were scanned", {
      targetId,
      folder: skillsFolder,
      offered: skills.filter((skill) => skill.problem === null).length,
      notOffered: skills.filter((skill) => skill.problem !== null).length,
      gone,
    });
  });
