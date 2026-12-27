/**
 * What waits for the operator on one target (round needsyou, A21): the Needs you page's list
 * and every number other screens show for it.
 *
 * {@link needsYouEntries} is the one derivation: each goal's own rows (`needsYou.ts`, the ones
 * its "Needs you · N" counts), the constraints that wait, and the questions the target's
 * agents hold their sessions with. {@link needsYouViewOf} puts on each entry what the page
 * shows of it; the number of a target is how many entries there are ({@link needsYouCountOf}).
 */
import type {
  CriticalActionView,
  IntentView,
  NeedsYouItem,
  NeedsYouKind,
  PlannerQuestionView,
} from "@bit/contracts";
import { Effect } from "effect";

import type { StoredCriticalAction } from "../persistence/goalSessionStore";
import type { ObservationStore, StoredGoal } from "../persistence/store";
import { criticalActionPlace, workerWords } from "../plan/criticalQuestion";
import type { WaitingQuestion } from "../run/sessionActivity";
import { intentViewsOf } from "./intentViews";

type Store = ObservationStore["Service"];

/** One thing to decide, before what the page shows of it is read. */
type NeedsYouEntry = { readonly since: number } & (
  | {
      readonly kind: NeedsYouKind;
      readonly subjectId: string;
      readonly goalId: string;
      readonly intentId: string | null;
    }
  | { readonly kind: "constraint"; readonly subjectId: string }
  | {
      readonly kind: "agent_question";
      readonly subjectId: string;
      readonly asked: WaitingQuestion;
    }
);

const keyOf = (entry: NeedsYouEntry): string =>
  `${entry.kind}:${entry.subjectId}`;

/** An agent holds its session until these are settled, so they come first. */
const agentWaits = (entry: NeedsYouEntry): boolean =>
  entry.kind === "critical_action" || entry.kind === "agent_question";

const inOrder = (entries: readonly NeedsYouEntry[]): readonly NeedsYouEntry[] =>
  [...entries].sort(
    (a, b) =>
      Number(agentWaits(b)) - Number(agentWaits(a)) ||
      a.since - b.since ||
      keyOf(a).localeCompare(keyOf(b)),
  );

/**
 * What waits on the target, in the page's order. `asked` is what its agents ask now, from
 * this process's memory: the goal agents' and the importer's own questions. A critical action
 * is docked as a question too, and is the goal's row, never counted twice.
 */
const needsYouEntries = Effect.fnUntraced(function* (
  store: Store,
  targetId: string,
  asked: readonly WaitingQuestion[],
) {
  const goals = (yield* store.goals()).filter(
    (goal) => goal.targetId === targetId,
  );
  const constraints = yield* store.waitingConstraints(targetId);
  const entries = inOrder([
    ...goals.flatMap((goal) =>
      goal.needsYou.map((each) => ({ ...each, goalId: goal.goalId })),
    ),
    ...constraints.map((each) => ({
      kind: "constraint" as const,
      subjectId: each.id,
      since: each.since,
    })),
    ...asked.flatMap((each) =>
      each.question.tag !== "critical" &&
      (each.subject._tag === "goal" || each.subject._tag === "import")
        ? [
            {
              kind: "agent_question" as const,
              subjectId: each.question.questionId,
              since: each.since,
              asked: each,
            },
          ]
        : [],
    ),
  ]);
  return { goals, entries };
});

/** How much waits on the target: the page's number, without what the page shows. */
export const needsYouCountOf = (
  store: Store,
  targetId: string,
  asked: readonly WaitingQuestion[],
) =>
  Effect.map(
    needsYouEntries(store, targetId, asked),
    ({ entries }) => entries.length,
  );

const criticalView = (action: StoredCriticalAction): CriticalActionView => ({
  actionId: action.actionId,
  kind: action.kind,
  goalId: action.goalId,
  goalSessionId: action.goalSessionId,
  attemptId: action.attemptId,
  intentId: action.intentId,
  message: action.message,
  why: action.why,
  state: action.state,
  outcome: action.outcome,
  requestedAt: action.requestedAt,
  settledAt: action.settledAt,
});

/**
 * The list with what the page shows of each entry. An entry whose row is gone by the time it
 * is read — settled between the two reads — is left out: it waits no more.
 */
export const needsYouViewOf = Effect.fnUntraced(function* (
  store: Store,
  targetId: string,
  asked: readonly WaitingQuestion[],
) {
  const { goals, entries } = yield* needsYouEntries(store, targetId, asked);
  const named = (kind: NeedsYouEntry["kind"]) =>
    entries.some((entry) => entry.kind === kind);

  const intentIds = new Set(
    entries.flatMap((entry) =>
      "intentId" in entry && entry.intentId !== null ? [entry.intentId] : [],
    ),
  );
  const stored = [];
  for (const intentId of intentIds) {
    const intent = yield* store.intent(intentId);
    if (intent !== undefined) stored.push(intent);
  }
  const intents = new Map<string, IntentView>(
    (yield* intentViewsOf(store, stored)).map((view) => [view.intentId, view]),
  );
  const questions = new Map<string, PlannerQuestionView>();
  for (const goal of goals)
    if (goal.needsYou.some((each) => each.kind === "planner_question"))
      for (const question of yield* store.plannerQuestions(goal.goalId))
        questions.set(question.questionId, question);
  const actions = new Map(
    named("critical_action")
      ? (yield* store.pendingCriticalActions({ targetId })).map((action) => [
          action.actionId,
          action,
        ])
      : [],
  );
  const constraints = new Map(
    named("constraint")
      ? (yield* store.constraintsView(targetId)).waiting.map((each) => [
          each.id,
          each,
        ])
      : [],
  );

  const items: NeedsYouItem[] = [];
  for (const entry of entries) {
    const common = { key: keyOf(entry), since: entry.since };
    switch (entry.kind) {
      case "agent_question": {
        const subject = entry.asked.subject;
        items.push({
          ...common,
          kind: entry.kind,
          questionId: entry.subjectId,
          questions: entry.asked.question.fields.map((field) => field.question),
          goalId: subject._tag === "goal" ? subject.goalId : null,
          goalSessionId: subject._tag === "goal" ? subject.goalSessionId : null,
          importerSessionId:
            subject._tag === "import" ? entry.asked.harnessSessionId : null,
        });
        break;
      }
      case "constraint": {
        const constraint = constraints.get(entry.subjectId);
        if (constraint !== undefined)
          items.push({ ...common, kind: entry.kind, constraint });
        break;
      }
      case "planner_question": {
        const question = questions.get(entry.subjectId);
        if (question !== undefined)
          items.push({
            ...common,
            kind: entry.kind,
            goalId: entry.goalId,
            question,
          });
        break;
      }
      case "critical_action": {
        const action = actions.get(entry.subjectId);
        if (action === undefined) break;
        const place = yield* criticalActionPlace(store, action);
        items.push({
          ...common,
          kind: entry.kind,
          goalId: entry.goalId,
          action: criticalView(action),
          worker: workerWords(place),
          intentQuestion: place.intentQuestion,
        });
        break;
      }
      case "round_stopped": {
        // Newest first, so the round's number counts from the end.
        const rounds = yield* store.roundsForGoal(entry.goalId);
        const at = rounds.findIndex((each) => each.roundId === entry.subjectId);
        const round = rounds[at];
        if (round === undefined || round.stopped === null) break;
        items.push({
          ...common,
          kind: entry.kind,
          goalId: entry.goalId,
          roundId: round.roundId,
          roundNumber: rounds.length - at,
          stopped: round.stopped,
          hasFallback: round.chain?.fallbackMain !== undefined,
        });
        break;
      }
      case "goal_paused": {
        const pause = goals.find(
          (each) => each.goalId === entry.goalId,
        )?.pausedByPlanner;
        // Resumed between the two reads: nothing waits any more.
        if (pause != null)
          items.push({
            ...common,
            kind: entry.kind,
            goalId: entry.goalId,
            pause,
          });
        break;
      }
      default: {
        const intent = intents.get(entry.intentId ?? "");
        if (intent !== undefined)
          items.push({
            ...common,
            kind: entry.kind,
            subjectId: entry.subjectId,
            goalId: entry.goalId,
            intent,
          });
      }
    }
  }
  const under = new Set(
    items.flatMap((item) => ("goalId" in item ? [item.goalId] : [])),
  );
  return {
    items,
    goals: goals.filter((goal): goal is StoredGoal => under.has(goal.goalId)),
    runningWorkers: yield* store.runningWorkers(),
  };
});
