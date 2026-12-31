/**
 * One worker's run, whole, as the worker evaluator reads it (round workerfb1): what bit sent
 * it, everything it wrote and called, and what came back, uncut. The main agent evaluator's
 * read (`plan/mainTranscript.ts`) on an attempt, with what differs for a worker:
 *
 * - **Its instructions are in two places.** The question and the scope are what `read_task`
 *   answered, so they are in the transcript. Its rules, facts and constraints are its system
 *   prompt, which Pi keeps in its session file and Claude Code does not. bit stores no copy,
 *   but every part of it is on the attempt's row or stamped on it, so for Claude Code it is
 *   built again and put first. A run cut off before `read_task` answered lacks the question
 *   and the scope as well; they are then added.
 * - **One session may hold several attempts**: a worker that was paused, or parked on a
 *   report, and resumed. It is one worker on one question, so all of it is read, with a note
 *   where it was resumed: judged by its last part alone, a test it did before the pause would
 *   read as one it never did.
 */
import type { SafetyStop } from "@bit/contracts";
import { bareAttemptToolName } from "@bit/contracts";
import { roleSystemPrompt } from "@bit/prompts";
import { Effect } from "effect";

import { agentNamed } from "../agent/promptTexts";
import { readScopeBlock } from "../briefing/scopeBlock";
import type { MessageEntry } from "../harness/agentHarness";
import type { HarnessResolver } from "../harness/resolver";
import {
  definitionOfWorker,
  type AttemptRow,
  type ObservationStore,
} from "../persistence/store";
import {
  pageable,
  part,
  wholeLines,
  type MainTranscript,
} from "../plan/mainTranscript";
import { attemptPart, sessionSiblings, sliceAttemptOf } from "./sessionSlices";
import { linesWithStops } from "./workerChain";

/** Where `read_task` first answered in these entries, or -1. */
export const taskReadAt = (
  entries: readonly MessageEntry[],
  attemptId: string,
): number => {
  const calls = new Set<string>();
  for (const [index, entry] of entries.entries())
    for (const each of entry.parts) {
      if (
        each._tag === "toolCall" &&
        bareAttemptToolName(each.tool, attemptId) === "read_task"
      )
        calls.add(each.callId);
      if (each._tag === "toolResult" && !each.failed && calls.has(each.callId))
        return index;
    }
  return -1;
};

const RESUMED =
  "[bit notes] The worker was paused here and resumed in the same session. What it did before this line is its own work on the same question, and counts.";

/** What the session holds of the worker before the attempt's own part. */
export const earlierPart = (
  entries: readonly MessageEntry[],
  own: readonly MessageEntry[],
): readonly MessageEntry[] => {
  const first = own[0];
  return first === undefined ? [] : entries.slice(0, entries.indexOf(first));
};

/** The whole read in lines, as the evaluator gets it. */
export const evaluatedAttempt = (input: {
  readonly entries: readonly MessageEntry[];
  readonly own: readonly MessageEntry[];
  readonly attemptId: string;
  readonly stops: readonly SafetyStop[];
  /** Its system prompt, for a harness whose file has none. */
  readonly systemPrompt: string | undefined;
  /** The question and the scope, for a run that never read its task. */
  readonly task: string;
}): readonly string[] => {
  const earlier = earlierPart(input.entries, input.own);
  const hasTask = [earlier, input.own].some(
    (entries) => taskReadAt(entries, input.attemptId) >= 0,
  );
  return [
    ...(input.systemPrompt === undefined
      ? []
      : [part("bit sent, as its system prompt", input.systemPrompt)]),
    ...earlier.flatMap(wholeLines),
    ...(hasTask
      ? []
      : [
          part(
            "bit notes: it never read its task, which holds this",
            input.task,
          ),
        ]),
    // Pi's system prompt opens the session: alone, it is no work.
    ...(earlier.some((entry) => entry.type !== "system") ? [RESUMED] : []),
    ...linesWithStops(input.own, input.stops, wholeLines),
  ];
};

/**
 * What an attempt's system prompt was, built again from what is stamped on it: its agent's
 * words, the facts at its revision, the constraints it was given.
 */
const systemPromptOf = Effect.fnUntraced(function* (
  store: ObservationStore["Service"],
  row: AttemptRow,
  goalId: string,
) {
  const agent = yield* agentNamed(
    store,
    row.target_id,
    row.definition_id ?? definitionOfWorker(row.worker),
    "worker",
  );
  const facts =
    row.facts_revision === null
      ? null
      : yield* store.factsForIntent(
          row.target_id,
          row.intent_id,
          row.facts_revision,
        );
  const constraints = yield* store.constraintsForAttempt(
    row.target_id,
    row.id,
    row.intent_id,
  );
  const yolo = yield* store.yoloOf(goalId);
  return roleSystemPrompt(agent.persona, {
    role: "worker",
    facts: facts === null ? null : { given: facts.given, below: facts.below },
    constraints: { given: constraints.prompt, below: constraints.now.below },
    ...(yolo === undefined ? {} : { yolo: true }),
  });
});

/** Reads one attempt back from the harness that ran it, for the worker evaluator. */
export const readWorkerTranscript = Effect.fnUntraced(function* (
  resolver: HarnessResolver["Service"] | undefined,
  store: ObservationStore["Service"],
  of: { readonly targetId: string; readonly attemptId: string },
) {
  const none = (missing: string): MainTranscript => ({ lines: [], missing });
  const row = yield* store.loadAttempt(of.attemptId, of.targetId);
  const sessionId = row?.harness_session_id ?? null;
  if (row === undefined || sessionId === null)
    return none("the worker never had a session, so there is no transcript");
  if (resolver === undefined)
    return none(
      "no harness runs on this server, so its transcript cannot be read",
    );
  const read = yield* resolver
    .resolve(row.harness_instance_id ?? undefined)
    .pipe(
      Effect.flatMap((resolved) =>
        Effect.map(
          resolved.harness
            .messages(sessionId, { wholeSession: true, uncut: true })
            .pipe(Effect.timeout("15 seconds")),
          (entries) => ({ entries, driver: resolved.harness.instance.driver }),
        ),
      ),
      Effect.result,
    );
  if (read._tag === "Failure")
    return none(`its transcript could not be read: ${read.failure.message}`);
  const { entries, driver } = read.success;
  const intent = yield* store.intent(row.intent_id);
  if (intent === undefined) return none("its intent is gone");
  const own = attemptPart(
    entries,
    sliceAttemptOf(row),
    sessionSiblings(row, yield* store.attemptsForIntent(row.intent_id)),
  ).entries;
  if (own.length === 0 && row.safety_stops.length === 0)
    return none("the harness holds no messages of its part of the session");
  const scope = yield* readScopeBlock(store, of.targetId, "worker");
  return {
    lines: pageable(
      evaluatedAttempt({
        entries,
        own,
        attemptId: row.id,
        stops: row.safety_stops,
        // Pi's own file has it (the operator's rule of 2026-12-27, as for the main agent).
        systemPrompt:
          driver === "pi"
            ? undefined
            : yield* systemPromptOf(store, row, intent.goalId),
        task: [`Its question:\n${intent.question}`, scope.block ?? ""]
          .filter((each) => each !== "")
          .join("\n\n"),
      }),
    ),
    missing: null,
  } satisfies MainTranscript;
});
