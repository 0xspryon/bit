/**
 * Which skills a session is handed (findings loop F3).
 *
 * | session                         | bit's own, by tool | the operator's                         |
 * | ------------------------------- | ------------------ | -------------------------------------- |
 * | a planner round's main agent    | yes                | every planner skill the target offers  |
 * | a worker                        | yes                | the worker skills chosen for its intent |
 * | challenger, butler, goal agent, importer | yes       | none                                   |
 *
 * **Names, not copies.** An intent's skills are fixed, by name, when it is created
 * (`intent_skills`), so a resumed or reopened attempt is handed the same names. The text is
 * the skill's as the target's records hold it when the session starts: an edit reaches the
 * next session once a scan has read it, and a name whose skill is gone or not offered is
 * skipped with a log line. Skills are guidance, never authority: no session is refused for
 * want of one, and a failure to read the records starts it with bit's own skills only.
 */
import type { PromptRole, SkillRole } from "@bit/contracts";
import { Effect } from "effect";

import {
  withTargetStore,
  type TargetStores,
} from "../persistence/targetStores";
import { isBitWorkerSkill } from "./catalogue";
import type { BitSkills, InstalledSkill } from "./skillStore";

/** The operator's skills each role is handed, or `undefined` for a role that gets none. */
export const operatorSkillRole = (role: PromptRole): SkillRole | undefined =>
  role === "main" ? "planner" : role === "worker" ? "worker" : undefined;

/**
 * The skills of one session: bit's own for its role, then the operator's for its target.
 * `workerSkills` are the names chosen for a worker's intent; a planner's main agent takes
 * every planner skill offered.
 */
export const sessionSkills = (
  skills: BitSkills["Service"],
  stores: TargetStores["Service"],
  input: {
    readonly role: PromptRole;
    readonly targetId: string;
    readonly workerSkills?: readonly string[] | undefined;
  },
): Effect.Effect<readonly InstalledSkill[]> =>
  Effect.gen(function* () {
    const kind = operatorSkillRole(input.role);
    // bit's own skills an intent named (encv D6) are among its role's already, by tool.
    const named = (input.workerSkills ?? []).filter(
      (name) => !isBitWorkerSkill(name),
    );
    // A worker whose intent chose none of the operator's is handed none of them.
    if (kind === undefined || (kind === "worker" && named.length === 0))
      return yield* skills.forRole(input.role);
    const set = yield* Effect.result(
      withTargetStore(stores, input.targetId, (store) =>
        store.skillSet(input.targetId),
      ),
    );
    if (set._tag === "Failure") {
      yield* Effect.logWarning(
        "a target's skills could not be read; its session starts with bit's own only",
        { targetId: input.targetId, role: input.role, cause: set.failure },
      );
      return yield* skills.forRole(input.role);
    }
    const offered = set.success.skills.flatMap((skill) =>
      skill.role === kind &&
      skill.problem === null &&
      skill.name !== null &&
      skill.description !== null
        ? [
            {
              name: skill.name,
              description: skill.description,
              body: skill.body,
            },
          ]
        : [],
    );
    return yield* skills.forRole(input.role, {
      targetId: input.targetId,
      role: kind,
      offered,
      names: kind === "planner" ? offered.map((skill) => skill.name) : named,
    });
  });
