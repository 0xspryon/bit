/**
 * What was reached through a target's hosts, as the browser reads it (round contexts3): the
 * Surface graph's rows and panel, and what one observation connects.
 *
 * The rows are the store's (`targetContexts`) and the state is `contextStateOf`'s, both as
 * the agents' reads take them (`briefing/contexts.ts`); this file only picks the evidence a
 * reader may see and puts one observation's entries on one way in together. A goal's view
 * takes the goals it reads, the whole target's takes all.
 */
import {
  contextStateOf,
  isStanding,
  type ConnectionShows,
  type ContextOriginView,
  type ObservationConnectionView,
  type SurfaceContextView,
  type WayInObservationView,
} from "@bit/contracts";
import { Effect } from "effect";

import type {
  ConnectionObservation,
  ContextOrigin,
  RelationshipEvidence,
} from "../persistence/contextStore";
import type { ObservationStore } from "../persistence/store";

type Store = Pick<
  ObservationStore["Service"],
  | "targetContexts"
  | "connectionObservations"
  | "surfaceNodePaths"
  | "readableGoals"
  | "targetPermissions"
>;

/** Strongest first: what one observation showed on a way in, when it recorded several. */
const STRONGEST: readonly ConnectionShows[] = [
  "impact",
  "reached",
  "suggests",
  "not_reached",
];

const originView =
  (paths: ReadonlyMap<string, string>) =>
  (origin: ContextOrigin): ContextOriginView =>
    "nodeId" in origin
      ? { path: paths.get(origin.nodeId) ?? origin.nodeId }
      : { contextId: origin.contextId };

/**
 * One way in's evidence as its observations, newest first, each once. A merge can put a part
 * the operator took back beside one that stands, on one way in: the observation is withdrawn
 * only when all of it is, and what still stands says what it showed.
 */
const wayInObservations = (
  evidence: readonly RelationshipEvidence[],
  known: ReadonlyMap<string, ConnectionObservation>,
): WayInObservationView[] =>
  [...new Set(evidence.map((each) => each.observationId))]
    .flatMap((id): WayInObservationView[] => {
      const observation = known.get(id);
      const own = evidence.filter((each) => each.observationId === id);
      const [first] = own;
      if (observation === undefined || first === undefined) return [];
      const kept = own.filter((each) => each.withdrawnAt === null);
      const speaking = kept.length === 0 ? own : kept;
      return [
        {
          observationId: id,
          sequence: observation.sequence,
          claim: observation.claim,
          goalId: observation.goalId,
          goalTitle: observation.goalTitle,
          recordedAt: observation.recordedAt,
          shows:
            STRONGEST.find((shows) =>
              speaking.some((each) => each.shows === shows),
            ) ?? first.shows,
          waiting: first.waiting,
          dismissed: first.counted
            ? null
            : (observation.dismissed ?? { decidedBy: null, reason: null }),
          withdrawn:
            kept.length > 0 || first.withdrawnAt === null
              ? null
              : { at: first.withdrawnAt, reason: first.withdrawnReason ?? "" },
        },
      ];
    })
    .sort((a, b) => b.sequence - a.sequence);

/** A target's contexts as one goal reads them; `goalId` null is the whole target. */
export const surfaceContexts = Effect.fnUntraced(function* (
  store: Store,
  targetId: string,
  goalId: string | null,
) {
  const all = yield* store.targetContexts(targetId);
  const permissions = yield* store.targetPermissions(targetId);
  const target = {
    option: permissions.target,
    lastSet: permissions.targetLastSet,
  };
  if (all.length === 0) return { goalId, target, contexts: [] };
  const permitted = new Map(
    permissions.services.map((each) => [each.contextId, each]),
  );
  const origin = originView(yield* store.surfaceNodePaths(targetId));
  const known = new Map(
    (yield* store.connectionObservations(targetId)).map((each) => [
      each.observationId,
      each,
    ]),
  );
  const goals =
    goalId === null ? null : new Set(yield* store.readableGoals(goalId));
  const contexts = all.map((context): SurfaceContextView => {
    const waysIn = context.waysIn.map((way) => ({
      ...way,
      evidence:
        goals === null
          ? way.evidence
          : way.evidence.filter(
              (each) => each.goalId !== null && goals.has(each.goalId),
            ),
    }));
    const evidence = waysIn.flatMap((way) => way.evidence);
    const state = contextStateOf({ waysIn });
    const its = permitted.get(context.contextId);
    return {
      contextId: context.contextId,
      kind: context.kind,
      name: context.name,
      address: context.address,
      behind: origin(context.vantage),
      status: evidence.length === 0 ? null : state.status,
      impact: evidence.length === 0 ? null : state.impact,
      reached: [
        ...new Set(
          evidence.flatMap((each) =>
            each.resource !== null &&
            isStanding(each) &&
            (each.shows === "reached" || each.shows === "impact")
              ? [each.resource]
              : [],
          ),
        ),
      ],
      waysIn: waysIn.map((way, index) => ({
        relationshipId: way.relationshipId,
        from: origin(way.from),
        status:
          way.evidence.length === 0 ? null : (state.waysIn[index] ?? null),
        observations: wayInObservations(way.evidence, known),
      })),
      // One recorded between the two reads follows the target, as every new one does.
      permission: {
        own: its?.own ?? null,
        holds: its?.permission.holds ?? permissions.target,
        because: its?.permission.because ?? "target",
        history: [...(its?.history ?? [])],
      },
    };
  });
  return { goalId, target, contexts };
});

/** What one observation connects, in the order it recorded it. */
export const observationConnections = Effect.fnUntraced(function* (
  store: Pick<Store, "targetContexts" | "surfaceNodePaths">,
  targetId: string,
  observationId: string,
) {
  const all = yield* store.targetContexts(targetId);
  const own = all.flatMap((context) =>
    context.waysIn.flatMap((way) =>
      way.evidence
        .filter((each) => each.observationId === observationId)
        .map((evidence) => ({ context, from: way.from, evidence })),
    ),
  );
  if (own.length === 0) return [];
  const origin = originView(yield* store.surfaceNodePaths(targetId));
  const nameOf = (contextId: string) =>
    all.find((each) => each.contextId === contextId)?.name ?? contextId;
  return own
    .sort((a, b) => a.evidence.position - b.evidence.position)
    .map(({ context, from, evidence }): ObservationConnectionView => {
      const through = origin(from);
      return {
        contextId: context.contextId,
        name: context.name,
        shows: evidence.shows,
        resource: evidence.resource,
        through:
          "path" in through
            ? through
            : { ...through, name: nameOf(through.contextId) },
        withdrawnReason: evidence.withdrawnReason,
      };
    });
});
