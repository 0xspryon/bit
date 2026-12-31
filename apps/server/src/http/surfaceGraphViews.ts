/**
 * The Surface graph page's node read (SGP): what one goal has recorded on one node, built
 * from the reads bit's agents already make and the page's own counts. Nothing here counts,
 * scores or derives anything of its own:
 *
 * - **observations** are the node read's (`nodeObservations`, `ancestors: false`) — the one
 *   query `read_node_observations` runs, so the goals the goal reads (ST4) are in it and a
 *   dismissed observation is not — and the positives the page counts here
 *   (`surfaceCounts`), each filled in from its goal's own `observationsForGoal`;
 * - **questions** are the briefing's own derivation, `openQuestionsOf`, over each readable
 *   goal's four reads (what `list_open_questions` and `read_observation` run), kept where
 *   the question is about this node and still open — "not answered with evidence", which
 *   is the tree's open-question count's rule, so the sheet lists what the row's Q counts.
 *   An answered question is left out here, as a finished intent is: a filter over an
 *   existing read, not a new count;
 * - **intents** are the goal's own (`intentsForGoal`) that name the node
 *   (`intentNodesForGoal`) and are not finished — the tree's intent count's rule.
 */
import type {
  SurfaceNodeIntent,
  SurfaceNodeObservation,
  SurfaceNodeQuestion,
  SurfaceNodeRecordsView,
} from "@bit/contracts";
import { Effect } from "effect";

import { openQuestionsOf } from "../briefing/briefing";
import type { ObservationStore } from "../persistence/store";

/** The intent statuses the tree's Int counts: not finished. */
const UNFINISHED = new Set(["proposed", "open", "claimed"] as const);
type Unfinished = SurfaceNodeIntent["status"];
const isUnfinished = (status: string): status is Unfinished =>
  UNFINISHED.has(status as Unfinished);

/**
 * One goal's records on the node a path names. Fails as the store's `SurfaceRefused` when
 * the path names no node; the caller has checked the goal is the target's.
 */
export const surfaceNodeRecords = (
  store: ObservationStore["Service"],
  targetId: string,
  goalId: string,
  path: string,
) =>
  Effect.gen(function* () {
    const found = yield* store.nodeObservations({
      goalId,
      path,
      ancestors: false,
    });
    const nodePath = found.node.path;
    const readable = yield* store.readableGoals(goalId);
    const titles = new Map(
      (yield* store.goals()).map((goal) => [goal.goalId, goal.title]),
    );
    const titleOf = (id: string) => titles.get(id) ?? id;

    const onNode = new Set(found.rows.map((row) => row.observationId));
    // A positive with no placement counts on the lowest node above everything it tested,
    // which it need not have tested itself: what the row counts, the sheet lists.
    const { places } = yield* store.surfaceCounts(targetId, goalId);
    for (const [observationId, place] of places)
      if (place === nodePath) onNode.add(observationId);
    const observations: SurfaceNodeObservation[] = [];
    const questions: SurfaceNodeQuestion[] = [];
    for (const each of readable) {
      const read = yield* Effect.all({
        observations: store.observationsForGoal(each),
        dimensions: store.dimensionsForGoal(each),
        links: store.dimensionLinksForGoal(each),
        schedules: store.dimensionSchedulesForGoal(each),
      });
      for (const observation of read.observations) {
        if (!onNode.has(observation.observationId)) continue;
        observations.push({
          observationId: observation.observationId,
          sequence: observation.sequence,
          claim: observation.testedClaim,
          outcome: observation.outcome,
          inconclusiveReason: observation.inconclusiveReason ?? null,
          ...(observation.workerRefused === true
            ? { workerRefused: true as const }
            : {}),
          requestIds: (observation.requests ?? []).map(
            (request) => request.caidoId,
          ),
          recordedAt: observation.provenance.recordedAt,
          goalId: each,
          goalTitle: titleOf(each),
        });
      }
      for (const question of openQuestionsOf(
        read.observations,
        read.dimensions,
        read.links,
        read.schedules,
      )) {
        if (question.about !== nodePath) continue;
        if (question.status === "addressedWithEvidence") continue;
        questions.push({
          address: question.address,
          text: question.dimension,
          goalId: each,
          goalTitle: titleOf(each),
        });
      }
    }
    observations.sort((a, b) => a.sequence - b.sequence);

    const named = yield* store.intentNodesForGoal(goalId);
    const intents: SurfaceNodeIntent[] = [];
    for (const intent of yield* store.intentsForGoal(goalId)) {
      const status = intent.status;
      if (!isUnfinished(status)) continue;
      if (!(named.get(intent.intentId) ?? []).includes(nodePath)) continue;
      intents.push({
        intentId: intent.intentId,
        status,
        text: intent.question,
        kind: intent.kind,
        goalId,
        goalTitle: titleOf(goalId),
      });
    }
    const view: SurfaceNodeRecordsView = {
      goalId,
      path: nodePath,
      observations,
      questions,
      intents,
    };
    return view;
  });
