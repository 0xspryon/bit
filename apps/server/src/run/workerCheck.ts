/**
 * One run of the **worker evaluator** (round workerfb1): whether the model of a worker that
 * ended without a positive refused part of its test.
 *
 * The chain's step asks before the next worker starts, so the handoff can say it, and only
 * where the goal names a fallback worker (`run/supervisor.ts`). A run is a session of its
 * own, opened as a triager's is (`run/triage.ts`): the run's row, the session, a credential
 * that opens only `worker-evaluator/mcp`, and one message with the attempt's transcript. Its
 * answer is written by its tool, once, on the attempt; nothing here decides what it means.
 */
import { WORKER_EVALUATOR_MCP_SERVER, evaluatorPillFor } from "@bit/contracts";
import {
  roleSystemPrompt,
  sessionPermissions,
  workerEvaluationMessage,
} from "@bit/prompts";
import { Cause, Duration, Effect, Exit, Layer, Redacted } from "effect";

import { agentNamed } from "../agent/promptTexts";
import { logRefusedOpen } from "../harness/harnessFailure";
import { resolveThinkingOptions } from "../harness/modelOptions";
import { askHarnessModels, HarnessResolver } from "../harness/resolver";
import { roleDirectory } from "../harness/roleDirectory";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore } from "../persistence/fleet";
import { TargetStores } from "../persistence/targetStores";
import { givenOf, transcriptRoom } from "../plan/mainTranscript";
import { WorkerEndpoints } from "./supervisor";
import { checkerInstances, triagerCatalogue } from "./triage";
import { WorkerChecks, ranFamily, workerEndedLine } from "./workerCheckApi";
import { readWorkerTranscript } from "./workerTranscript";

/** How long one run may take: the main agent evaluator's. */
const EVALUATOR_WAIT = Duration.minutes(5);
/** How long a harness is given to answer an ask that is not the evaluation itself. */
const ASK_TIMEOUT = Duration.seconds(10);

export const workerChecksLayer = (options?: {
  readonly wait?: Duration.Input | undefined;
}): Layer.Layer<
  WorkerChecks,
  never,
  TargetStores | FleetStore | HarnessResolver | McpCredentials | WorkerEndpoints
> =>
  Layer.effect(
    WorkerChecks,
    Effect.gen(function* () {
      const stores = yield* TargetStores;
      const fleet = yield* FleetStore;
      const resolver = yield* HarnessResolver;
      const credentials = yield* McpCredentials;
      const endpoints = yield* WorkerEndpoints;
      const wait = Duration.fromInputUnsafe(options?.wait ?? EVALUATOR_WAIT);

      const run = (targetId: string, attemptId: string) =>
        Effect.gen(function* () {
          const store = yield* stores.open(targetId);
          const row = yield* store.loadAttempt(attemptId, targetId);
          const intent =
            row === undefined ? undefined : yield* store.intent(row.intent_id);
          if (row === undefined || intent === undefined)
            return "the attempt is not recorded";
          const choice = (yield* store.goalSettings(intent.goalId)).settings
            .workerEvaluator;
          const agent = yield* agentNamed(
            store,
            targetId,
            choice.definitionId,
            "worker_evaluator",
          );
          yield* askHarnessModels(
            resolver,
            checkerInstances(choice.pill, resolver),
          );
          const pill = evaluatorPillFor(
            choice.pill,
            triagerCatalogue(resolver),
            ranFamily(resolver, row),
          );
          const { harness } = yield* resolver.resolve(
            pill.harness ?? undefined,
          );
          const model = pill.model ?? harness.instance.defaultModel;
          const thinking = yield* resolveThinkingOptions(
            harness,
            model,
            pill.thinking,
            "a worker evaluator",
          );

          const transcript = yield* readWorkerTranscript(resolver, store, {
            targetId,
            attemptId,
          });
          if (transcript.missing !== null)
            return `the run it looks at could not be read: ${transcript.missing}`;
          const given = givenOf(
            transcript.lines,
            transcriptRoom(
              harness.instance.models.find((each) => each.id === model)
                ?.contextLimit,
            ),
          );
          const dismissals = yield* store.lateDismissalsOf(attemptId);
          const message = workerEvaluationMessage({
            ended: workerEndedLine(row, dismissals.at(-1)?.reason ?? null),
            transcript: given,
          });

          // The row first, then the session it names.
          const provenance = harness.modelProvenance(model);
          const sessionId = harness.newSessionId();
          const runId = yield* store.openAttemptCheckRun({
            attemptId,
            targetId,
            definitionId: choice.definitionId,
            harnessSessionId: sessionId,
            harnessInstanceId: harness.instance.instanceId,
            providerId: provenance.providerId,
            modelId: provenance.modelId,
            thinking: thinking?.[0]?.value ?? null,
          });
          let failure: string | null = "it was stopped before it answered";
          yield* Effect.addFinalizer(() =>
            Effect.ignore(
              Effect.suspend(() => store.closeAttemptCheckRun(runId, failure)),
            ),
          );
          const ranOn = `'${harness.instance.instanceId}' on model '${model}'`;
          const why = yield* Effect.gen(function* () {
            const urls = yield* endpoints.urls;
            const target = yield* fleet.target(targetId);
            const directory = yield* roleDirectory({
              ensure: fleet.ensurePlanningDirectory(targetId, runId),
              workspace: target?.workspacePath,
            });
            const session = yield* harness
              .createSession({
                title: `Worker evaluator · ${intent.question.slice(0, 60)}`,
                model,
                directory,
                sessionId,
                permissions: sessionPermissions("worker_evaluator"),
                systemPrompt: roleSystemPrompt(agent.persona, {
                  role: "worker_evaluator",
                }),
                ...(thinking === undefined ? {} : { options: thinking }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  logRefusedOpen(
                    "a worker evaluator's session would not open",
                    { targetId, attemptId, runId },
                    harness.instance.instanceId,
                    cause,
                  ),
                ),
              );
            yield* Effect.addFinalizer((exit) =>
              Effect.gen(function* () {
                if (Exit.hasInterrupts(exit) || failure !== null)
                  yield* Effect.ignore(
                    harness
                      .interruptSession(session.id)
                      .pipe(Effect.timeout(ASK_TIMEOUT)),
                  );
                yield* Effect.ignore(
                  harness.endSession(session).pipe(Effect.timeout(ASK_TIMEOUT)),
                );
              }),
            );
            const credential = yield* credentials.issue(
              {
                _tag: "worker_evaluator",
                targetId,
                attemptId,
                runId,
                unreadFrom: given.left === 0 ? null : given.lines.length,
              },
              Duration.toMillis(wait) + 60_000,
            );
            yield* Effect.acquireRelease(
              harness.registerMcpServer(
                session.id,
                WORKER_EVALUATOR_MCP_SERVER,
                {
                  url: urls.workerEvaluatorMcp,
                  headers: {
                    authorization: Redacted.make(
                      `Bearer ${Redacted.value(credential.token)}`,
                    ),
                  },
                  directory,
                },
              ),
              () =>
                Effect.ignore(
                  harness.unregisterMcpServer(
                    session.id,
                    WORKER_EVALUATOR_MCP_SERVER,
                  ),
                ),
            );
            yield* harness.prompt(session.id, message);
            const idle = yield* harness
              .waitForIdle(session.id)
              .pipe(Effect.timeoutOption(wait));
            const answered = yield* store.loadAttempt(attemptId, targetId);
            if (answered != null && answered.checked !== null) return null;
            return idle._tag === "None"
              ? `the evaluator gave no answer within ${String(Math.round(Duration.toSeconds(wait)))} seconds`
              : `its session on ${ranOn} ended without an answer`;
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed(
                `its session on ${ranOn} failed: ${error.message}`,
              ),
            ),
          );
          failure = why;
          return why;
        }).pipe(
          Effect.scoped,
          Effect.catch((error) =>
            Effect.succeed(`it could not run: ${error.message}`),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.as(
                  Effect.logError("a worker evaluator's run failed", {
                    targetId,
                    attemptId,
                    cause,
                  }),
                  "it could not run: an error inside bit, logged by the server",
                ),
          ),
        );

      return WorkerChecks.of({ run });
    }),
  );
