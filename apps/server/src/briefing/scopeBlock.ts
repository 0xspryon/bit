/**
 * The scope block as a target has it now, with what agents may do with what they reach
 * through its hosts (round contexts4): read for a planner stage as it starts and for a worker
 * as its task is written.
 */
import {
  reachedThroughRules,
  renderScopeBlock,
  type ScopeAudience,
} from "@bit/prompts";
import { Effect } from "effect";

import type { ObservationStore } from "../persistence/store";

export const readScopeBlock = Effect.fnUntraced(function* (
  store: Pick<ObservationStore["Service"], "targetScope" | "targetPermissions">,
  targetId: string,
  audience: ScopeAudience,
) {
  const scope = yield* store.targetScope(targetId);
  const services = yield* store.targetPermissions(targetId);
  return {
    block: renderScopeBlock({ scope, audience, services }),
    /** The part on what is reached through a host, with the revision it was read at. */
    rules: reachedThroughRules(audience, services),
    permissionRevision: services.revision,
  };
});
