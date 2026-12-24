/**
 * Triage (findings loop F4): a fresh triager session checks a worker's positive against the
 * stored proxy requests it cites, while the worker's `record_observation` call waits.
 *
 * ## The flow, and who owns each part
 *
 * 1. The worker's tool call persists the claim as **triage running** under its operation id
 *    (`store.beginTriage`, one short transaction).
 * 2. {@link Triage.check} runs the claim's triage — or joins the one already in flight for
 *    it — and waits for what it comes to. **The triage is not the request's**: it runs in a
 *    fiber of this service, so a worker whose harness gave up on the call and retried under
 *    the same operation id waits for the same triage, never a second one.
 * 3. One run of the triager ({@link runTriager}) is a session of its own, opened like a
 *    planner stage: the run's row first, then the session it names, then a credential that
 *    opens only the triager's endpoint, the registration, and one message — the claim, its
 *    conditions and the cited request ids, never the worker's transcript. It ends when the
 *    triager calls `submit_verdict`, when its turn ends without one, or when its **budget**
 *    runs out; its scope then interrupts and ends the session, withdraws the registration
 *    and revokes the credential, whatever happened.
 * 4. The outcome is written once (`store.settleTriage`): valid and the observation is
 *    recorded; dismissed and nothing is, with the reason kept and counted; anything else
 *    and it is recorded **pending** with a typed cause.
 *
 * ## The budget, and the limits it sits under
 *
 * A worker's harness gives up on a tool call that is silent for too long, so the wait has
 * to end first. Measured on 2026-12-01 (`spike/toolCallLimitProbe.ts`, the report's table):
 *
 * - **Claude Code** ends an `http` MCP tool call after **60 s** ("The operation timed
 *   out."), and — with that limit raised — after **300 s** without a response or progress.
 *   Both are lifted for bit's own server by the registration's per-server `timeout`
 *   (`claudeCodeClient.ts`, {@link BIT_MCP_TOOL_TIMEOUT_MS}).
 * - **Pi**'s bit tools called the endpoint with Node's `fetch`, which fails at **300 s**
 *   (`UND_ERR_HEADERS_TIMEOUT`); the extension now uses `node:http`, which has no such
 *   limit.
 * - bit's own listener does not cut a request it is still answering: `Bun.serve`'s
 *   `idleTimeout` (60 s here) left a 300 s call alone.
 *
 * {@link TRIAGE_BUDGET_MS} is four minutes: "a few minutes" for a fast model reading a
 * handful of requests, under the 300 s floor either harness would hold to if bit's own
 * raise were ever lost, and under a goal's five-minute wind-down window.
 *
 * ## Stop, Pause, End
 *
 * A worker that is stopped, or whose goal winds down, takes its triage with it: the run is
 * interrupted — which ends the triager's session properly — and the claim is recorded
 * pending (`triager_failed`, with why), not lost. Two signals cut a triage: an attempt
 * settling ({@link AttemptSettlements}) and a wind-down asking it to wrap up
 * ({@link TriageCuts}); the worker's call then answers "recorded, awaiting a check" and the
 * worker can take the wind-down request.
 *
 * ## After the call
 *
 * A claim left pending is the operator's: Re-triage ({@link Triage.retriage}), Mark valid or
 * Dismiss. The one automatic re-triage is at startup ({@link Triage.begin}), for a claim a
 * server stop interrupted — never twice, which the row holds (`auto_retriaged`). A
 * re-triage uses the stored claim; no worker is involved.
 *
 * Whatever settles a claim, the chain is told ({@link LoopSignals}' `triageSettled`): an
 * intent that claim held open is driven on as if the verdict had come in the call.
 *
 * ## Run at most
 *
 * A triager session is not an attempt: it claims no intent and no folder, so it counts
 * toward neither a goal's nor the target's "Run at most" — a worker waiting on its own
 * triage can never be blocked by it.
 */
import {
  POSITIVE_RESULT,
  bitMcpServerName,
  triageClaimName,
  triagerPillFor,
  type ModelPill,
  type SettingsCatalogue,
  type TriageCause,
  type TriageTrigger,
  type TriageVerdict,
} from "@bit/contracts";
import {
  permissionsOn,
  roleSystemPrompt,
  sessionPermissions,
  triageClaimMessage,
  type TriageClaim,
} from "@bit/prompts";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Redacted,
  Schema,
  Stream,
} from "effect";

import { logRefusedOpen } from "../harness/harnessFailure";
import { agentNamed } from "../agent/promptTexts";
import { resolveThinkingOptions } from "../harness/modelOptions";
import {
  askHarnessModels,
  HarnessResolver,
  isReady,
} from "../harness/resolver";
import { roleDirectory } from "../harness/roleDirectory";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, readyForPickup } from "../persistence/fleet";
import { LEAVE_KINDS } from "../persistence/goalLoopStore";
import { newTriageRunId } from "../persistence/identifier";
import {
  TriageInputJson,
  storedRequests,
  type ObservationStore,
  type TriageSettled,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import {
  RUN_STOPPED_BY_SERVER,
  type StoredTriage,
} from "../persistence/triageStore";
import { makeProxyLookups, whyNoVerdict } from "./proxyLookup";
import {
  AttemptSettlements,
  LoopSignals,
  TriageCuts,
  announce,
} from "./steering";
import { WorkerEndpoints } from "./supervisor";
import { TRIAGE_BUDGET_MS, Triage, TriageUnavailable } from "./triageApi";

export { TRIAGE_BUDGET_MS, Triage, TriageUnavailable } from "./triageApi";

/** How long a harness is given to answer an ask that is not the triage itself. */
const ASK_TIMEOUT = Duration.seconds(10);

/** How long `submit_verdict`'s own answer is given to reach the triager before its session ends. */
const VERDICT_ANSWER_GRACE = Duration.millis(400);

/**
 * How long a triager that has given its verdict is given to end its own turn before bit
 * ends its session (F4 review 1, N2). Its protocol tells it to stop after `submit_verdict`,
 * and a model says a last sentence first; ending the session under that sentence left a Pi
 * check's transcript closing on "This turn was stopped before it finished." for a verdict
 * that was taken. A turn that does not end in this time is ended as before. The worker's
 * call waits this much longer at most, well inside what the budget leaves under either
 * harness's limit.
 */
export const VERDICT_LAST_WORDS_MS = 5_000;

/**
 * Why a positive was recorded couldn't-check without a triager (Follow-ups E, item 3b): on
 * the claim's card and in the worker's answer. It says where the operator registers the
 * proxy's MCP server, the one step that changes it.
 */
export const noProxyToolReason = (
  displayName: string,
  instanceId: string,
  file: string,
): string =>
  `No triager was started: the triager's harness, ${displayName} ('${instanceId}'), has no MCP server of yours registered (${file} lists none), so a triager would have no proxy tool to read the cited requests with. Register the proxy's MCP server there, then Re-triage.`;

/** What one run of the triager came to. */
type RunOutcome =
  | {
      readonly _tag: "verdict";
      readonly verdict: TriageVerdict;
      readonly cause: TriageCause | null;
      readonly reason: string;
    }
  | {
      readonly _tag: "none";
      readonly cause: TriageCause;
      readonly reason: string;
    };

/**
 * The instances a triager's or report reviewer's start asks for their models (fuq, R1-L7):
 * the one its pill names — the resolver's default for a pill that names a model only — and
 * every instance only for a pill that names neither, whose default rule picks across them
 * all ({@link triagerPillFor}).
 */
export const checkerInstances = (
  pill: ModelPill,
  resolver: HarnessResolver["Service"],
): "all" | readonly (string | null)[] =>
  pill.harness === null && pill.model === null
    ? "all"
    : [pill.harness ?? resolver.defaultInstanceId ?? null];

/** The harness instances as the triager's default-model rule reads them. */
export const triagerCatalogue = (
  resolver: HarnessResolver["Service"],
): SettingsCatalogue["instances"] =>
  resolver.instances.map((listing) => ({
    instanceId: listing.instance.instanceId,
    displayName: listing.instance.displayName,
    isDefault: listing.isDefault,
    ready: isReady(listing),
    catalogueKnown:
      isReady(listing) && listing.instance.catalogueRead !== false,
    defaultModel: listing.instance.defaultModel,
    models: listing.instance.models,
  }));

/** The triage service, built: see this module's header. */
export const triageLayer = (options?: {
  readonly budgetMs?: number | undefined;
  /** {@link VERDICT_LAST_WORDS_MS}, for a test that does not want to wait it out. */
  readonly lastWordsMs?: number | undefined;
}): Layer.Layer<
  Triage,
  never,
  TargetStores | FleetStore | HarnessResolver | McpCredentials | WorkerEndpoints
> =>
  Layer.effect(
    Triage,
    Effect.gen(function* () {
      const stores = yield* TargetStores;
      const fleet = yield* FleetStore;
      const resolver = yield* HarnessResolver;
      const credentials = yield* McpCredentials;
      const endpoints = yield* WorkerEndpoints;
      const signals = yield* Effect.serviceOption(LoopSignals);
      const settlements = yield* Effect.serviceOption(AttemptSettlements);
      const cuts = yield* Effect.serviceOption(TriageCuts);
      const layerScope = yield* Effect.scope;
      const budgetMs = options?.budgetMs ?? TRIAGE_BUDGET_MS;
      const lastWordsMs = options?.lastWordsMs ?? VERDICT_LAST_WORDS_MS;

      /** A first triage in flight: the claim's attempt, its run's fiber and its result. */
      interface Flight {
        readonly targetId: string;
        attemptId: string | undefined;
        run: Fiber.Fiber<RunOutcome> | undefined;
        /** Why it was cut short, when it was. */
        cut: string | undefined;
        readonly done: Deferred.Deferred<TriageSettled, TriageUnavailable>;
      }
      const flights = new Map<string, Flight>();
      /** Re-checks in flight, by claim: what Mark valid and Dismiss stop. */
      const rechecks = new Map<string, Fiber.Fiber<void>>();
      /**
       * Claims a re-check has been taken for and not yet started on (F4 review 1, N3):
       * between a request being accepted and its fiber being recorded, a second request
       * for the same claim is told one is running.
       */
      const requested = new Set<string>();
      /** Each open run's verdict signal, by run id. */
      const verdicts = new Map<string, Deferred.Deferred<void>>();
      /** Each open run's session, for the proxy-lookup guard (Follow-ups F, A). */
      const lookups = makeProxyLookups();

      const withStore = <A, E>(
        targetId: string,
        use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
      ) => Effect.scoped(Effect.flatMap(stores.open(targetId), use));

      /** Tells the chain a claim of this intent was settled. */
      const settled = (targetId: string, intentId: string) =>
        withStore(targetId, (store) => store.intent(intentId)).pipe(
          Effect.flatMap((intent) =>
            intent === undefined
              ? Effect.void
              : announce(signals, {
                  _tag: "triageSettled",
                  targetId,
                  goalId: intent.goalId,
                  intentId,
                }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "a settled triage could not be announced; an intent it holds is looked at again at the next start",
              { targetId, intentId, cause },
            ),
          ),
        );

      /**
       * One run of the triager on one claim, to its end. Never fails: whatever goes
       * wrong is a run with no verdict and a typed cause. Interruption passes through,
       * after this scope has interrupted and ended the session.
       */
      const runTriager = (
        targetId: string,
        triageId: string,
        trigger: TriageTrigger,
        onStarted: Effect.Effect<void> = Effect.void,
      ): Effect.Effect<RunOutcome> => {
        const failed = (reason: string): RunOutcome => ({
          _tag: "none",
          cause: "triager_failed",
          reason,
        });
        const body = Effect.gen(function* () {
          const store = yield* stores.open(targetId);
          const row = yield* store.triage(triageId);
          const stored = yield* store.triageClaim(triageId);
          if (row === undefined || stored === undefined)
            return failed(`triage ${triageId} is not recorded`);
          // An observation's claim is the worker's input as it was sent. A result's
          // (findings loop F5) has no input of that shape: its claim is on the row.
          const input =
            stored.subject === "result"
              ? undefined
              : yield* Schema.decodeUnknownEffect(TriageInputJson)(
                  stored.input,
                );
          // 1. Which triager, and where it runs: the goal's own choice, read now — a
          //    change applies to the next positive, never to one being checked.
          const settings =
            row.goalId === null
              ? undefined
              : yield* store.goalSettings(row.goalId);
          if (settings === undefined)
            return failed("the claim's goal is gone, so no triager is set");
          const choice = settings.settings.triager;
          const agent = yield* Effect.result(
            agentNamed(store, targetId, choice.definitionId, "triager"),
          );
          if (agent._tag === "Failure") return failed(agent.failure.message);
          // The models as the harness says them now (fup, item 1): the one the pill names
          // (fuq, R1-L7).
          yield* askHarnessModels(
            resolver,
            checkerInstances(choice.pill, resolver),
          );
          const pill = triagerPillFor(choice.pill, triagerCatalogue(resolver));
          const chosen = yield* Effect.result(
            resolver.resolve(pill.harness ?? undefined),
          );
          // A removed or down instance is named, never swapped for another (D3).
          if (chosen._tag === "Failure")
            return failed(
              `its harness could not be used: ${chosen.failure.message}`,
            );
          const harness = chosen.success.harness;
          const model = pill.model ?? harness.instance.defaultModel;
          const thinking = {
            options: yield* resolveThinkingOptions(
              harness,
              model,
              pill.thinking,
              "a triager",
            ),
          };
          const provenance = harness.modelProvenance(model);
          const ranOn = `'${harness.instance.instanceId}' on model '${model}'`;
          /*
           * No proxy read tool, no triager (Follow-ups E, item 3b; operator, 2026-12-08): an
           * instance whose configuration registers no MCP server of the operator's would give
           * the triager nothing to read a cited request with. It is not started — no run, no
           * session — and the positive is recorded couldn't-check at once, as a triager in
           * that session would have answered after a turn of its own (ST5: ~10 s on Haiku;
           * a GLM triager without one searched the machine for minutes, F1/F4). The check
           * names no proxy: any registration counts (`operatorMcp.ts`). An unreadable file is
           * not "none": the triager starts as before.
           */
          const servers = yield* harness.operatorMcpServers;
          if (servers._tag === "listed" && servers.names.length === 0)
            return {
              _tag: "none",
              cause: "proxy_unreachable",
              reason: noProxyToolReason(
                harness.instance.displayName,
                harness.instance.instanceId,
                servers.file,
              ),
            } satisfies RunOutcome;

          // 2. The row first, then the session it names.
          const runId = newTriageRunId();
          const sessionId = harness.newSessionId();
          const opened = yield* Effect.result(
            store.startTriageRun({
              runId,
              triageId,
              trigger,
              definitionId: choice.definitionId,
              harnessSessionId: sessionId,
              instanceId: harness.instance.instanceId,
              driver: harness.instance.driver,
              // What its session is started with below (Follow-ups L, fuh R1-L3).
              permissions: permissionsOn("triager", harness.instance.driver),
              providerId: provenance.providerId,
              modelId: provenance.modelId,
              model,
              thinking: thinking.options?.[0]?.value ?? null,
            }),
          );
          if (opened._tag === "Failure")
            return failed(
              `its run could not be recorded: ${opened.failure.message}`,
            );
          yield* onStarted;
          let ended: { cause: TriageCause; reason: string } | undefined;
          // Closed last of all: by then the session is gone and the verdict, if any, is
          // on the row.
          yield* Effect.addFinalizer((exit) =>
            Effect.ignore(
              store.finishTriageRun(
                runId,
                ended ??
                  (Exit.hasInterrupts(exit)
                    ? {
                        cause: "triager_failed",
                        reason:
                          flights.get(triageId)?.cut ??
                          "the check was stopped before it gave a verdict",
                      }
                    : undefined),
              ),
            ),
          );
          const none = (cause: TriageCause, reason: string): RunOutcome => {
            ended = { cause, reason };
            return { _tag: "none", cause, reason };
          };

          const urls = yield* endpoints.urls;
          // A sibling of the planning directories, never inside the workspace workers
          // run in (`harness/roleDirectory.ts`).
          const target = yield* fleet.target(targetId);
          const directory = yield* Effect.result(
            roleDirectory({
              ensure: fleet.ensurePlanningDirectory(targetId, runId),
              workspace: target?.workspacePath,
            }),
          );
          if (directory._tag === "Failure")
            return none(
              "triager_failed",
              `its directory could not be used: ${directory.failure.message}`,
            );

          const created = yield* Effect.result(
            harness.createSession({
              title: `Triage · ${triageClaimName(row)}`,
              model,
              directory: directory.success,
              sessionId,
              // Read-only on both harnesses: its one bit tool and the proxy's read tools —
              // on Claude Code what the operator's settings pre-approve, on Pi what their
              // server marks read-only (Follow-ups H). The role decides.
              permissions: sessionPermissions("triager"),
              systemPrompt: roleSystemPrompt(agent.success.persona, {
                role: "triager",
              }),
              ...(thinking.options === undefined
                ? {}
                : { options: thinking.options }),
            }),
          );
          if (created._tag === "Failure") {
            const reason = `its session on ${ranOn} would not open: ${created.failure.message}`;
            // The harness's refusal, to the error reporter (er fix 1, M3).
            yield* logRefusedOpen(
              "a triager session would not open",
              { targetId, triageId, runId, reason },
              harness.instance.instanceId,
              created.failure,
            );
            return none("triager_failed", reason);
          }
          const session = created.success;
          if (session.id !== sessionId)
            yield* Effect.ignore(store.bindTriageRunSession(runId, session.id));
          // Released last but one: the session is ended properly whatever the run came
          // to, after its registration is withdrawn and its credential revoked.
          yield* Effect.addFinalizer(() =>
            Effect.ignore(
              harness.endSession(session).pipe(Effect.timeout(ASK_TIMEOUT)),
            ),
          );

          // 3. Its own credential, for its own endpoint, revoked when this scope closes.
          const credential = yield* credentials.issue(
            { _tag: "triager", targetId, triageId, runId },
            budgetMs + 60_000,
          );
          const serverName = bitMcpServerName(runId);
          const registered = yield* Effect.result(
            Effect.acquireRelease(
              harness.registerMcpServer(session.id, serverName, {
                url: urls.triagerMcp,
                headers: {
                  authorization: Redacted.make(
                    `Bearer ${Redacted.value(credential.token)}`,
                  ),
                },
                directory: directory.success,
              }),
              () =>
                Effect.ignore(
                  harness.unregisterMcpServer(session.id, serverName),
                ),
            ),
          );
          if (registered._tag === "Failure")
            return none(
              "triager_failed",
              `its tool could not be registered: ${registered.failure.message}`,
            );
          // A stop or a timeout while it runs: interrupt its session before the
          // registration, the credential and the session go.
          yield* Effect.addFinalizer((exit) =>
            Exit.hasInterrupts(exit) || ended?.cause === "timed_out"
              ? Effect.ignore(
                  harness
                    .interruptSession(session.id)
                    .pipe(Effect.timeout(ASK_TIMEOUT)),
                )
              : Effect.void,
          );

          const given = yield* Deferred.make<void>();
          verdicts.set(runId, given);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              verdicts.delete(runId);
            }),
          );
          // 4. The one message: the claim, its conditions and the cited request ids.
          // A fact check's result is a result of a fixed statement (F5 review 1, F2): the
          // intent's own, read from the intent and sent word for word — never the
          // worker's text. A verification's has none (F5 review 2, L6): what it
          // reproduces is its intent's question, free text, which is not handed to a
          // triager to be shown clause by clause. Its result is checked as a claim.
          const of =
            input !== undefined ? undefined : yield* store.intent(row.intentId);
          const positive = of === undefined ? null : POSITIVE_RESULT[of.kind];
          const claim: TriageClaim =
            input === undefined
              ? {
                  observationId: triageId,
                  subject: "result",
                  testedClaim: stored.testedClaim,
                  resultLine: stored.resultLine,
                  setup: "",
                  cases: [],
                  requests: stored.requests,
                  ...(of === undefined ||
                  positive === null ||
                  of.kind !== "fact_check"
                    ? {}
                    : {
                        result: {
                          kind: of.kind,
                          statement: of.statement ?? of.question,
                          value: positive,
                        },
                      }),
                }
              : {
                  observationId: triageId,
                  testedClaim: input.testedClaim,
                  resultLine: input.resultLine,
                  setup: input.setup,
                  cases: input.cases.map((each) => ({
                    id: each.id,
                    purpose: each.purpose,
                    actors: each.actors,
                    actions: each.actions.map((action) => ({
                      actorId: action.actorId,
                      method: action.method,
                      endpoint: action.endpoint,
                      description: action.description,
                      observedBehavior: action.observedBehavior,
                    })),
                  })),
                  requests: storedRequests(input),
                };
          // Its messages, for a verdict from a session that has not read the cited
          // requests (Follow-ups F, A; Follow-ups J, R1-L2; Follow-ups L;
          // `proxyLookup.ts`). Watched before its one message is sent.
          yield* lookups.watch(
            runId,
            harness.messages(session.id),
            given,
            claim.requests.map((request) => request.caidoId),
            { driver: harness.instance.driver },
          );
          yield* Effect.addFinalizer(() => lookups.forget(runId));
          const prompted = yield* Effect.result(
            harness.prompt(session.id, triageClaimMessage(claim)),
          );
          if (prompted._tag === "Failure") {
            const reason = `${ranOn} would not take its message: ${prompted.failure.message}`;
            // The harness's refusal, to the error reporter (er fix 1, M3).
            yield* logRefusedOpen(
              "a triager session would not take its message",
              { targetId, triageId, runId, reason },
              harness.instance.instanceId,
              prompted.failure,
            );
            return none("triager_failed", reason);
          }

          // 5. Its verdict, the end of its turn without one, or the budget.
          const waited = yield* Effect.raceFirst(
            Effect.as(Deferred.await(given), "verdict" as const),
            Effect.as(
              Effect.result(harness.waitForIdle(session.id)),
              "idle" as const,
            ),
          ).pipe(Effect.timeoutOption(Duration.millis(budgetMs)));
          // `submit_verdict` announces the verdict from inside its own call. Its answer
          // is given a moment to reach the triager before the session's registration is
          // withdrawn — otherwise the check's transcript ends on a tool call that reads
          // "connection closed", for a verdict that was taken (seen live on Claude Code).
          // Then the triager is let end its own turn, within a bound (F4 review 1, N2):
          // ended under its last sentence, a Pi check's transcript closed on "This turn
          // was stopped before it finished."
          if (Option.isSome(waited) && waited.value === "verdict") {
            yield* Effect.sleep(VERDICT_ANSWER_GRACE);
            yield* Effect.ignore(harness.waitForIdle(session.id)).pipe(
              Effect.timeoutOption(Duration.millis(lastWordsMs)),
            );
          }
          const answered = yield* store.triageRun(runId);
          if (answered?.verdict != null)
            return {
              _tag: "verdict",
              verdict: answered.verdict,
              cause: answered.cause,
              reason: answered.reason ?? "",
            } satisfies RunOutcome;
          if (Option.isNone(waited))
            return none(
              "timed_out",
              `the triager gave no verdict within ${String(Math.round(budgetMs / 1000))} seconds`,
            );
          const status = yield* Effect.result(
            Effect.timeout(harness.sessionStatus(session.id), ASK_TIMEOUT),
          );
          // What its last tool call was refused with, when it was (round goaldef, part D).
          const why = yield* whyNoVerdict(harness.messages(session.id));
          return none(
            "triager_failed",
            `its session on ${ranOn} ended without a verdict${
              status._tag === "Success" &&
              status.success.outcome !== undefined &&
              status.success.outcome !== "succeeded"
                ? ` (the harness reports it ${status.success.outcome})`
                : ""
            }${why}`,
          );
        });
        return Effect.scoped(body).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.as(
                  Effect.logError("a triage run failed", {
                    targetId,
                    triageId,
                    cause,
                  }),
                  failed(
                    "the check could not be run: an error inside bit, logged by the server",
                  ),
                ),
          ),
        );
      };

      /** A run's outcome as the claim's first settlement. */
      const settlementOf = (outcome: RunOutcome) =>
        outcome._tag === "none"
          ? ({
              status: "pending",
              cause: outcome.cause,
              reason: outcome.reason,
            } as const)
          : outcome.verdict === "valid"
            ? ({ status: "valid", reason: outcome.reason } as const)
            : outcome.verdict === "dismissed"
              ? ({ status: "dismissed", reason: outcome.reason } as const)
              : ({
                  status: "pending",
                  cause: outcome.cause ?? "proxy_unreachable",
                  reason: outcome.reason,
                } as const);

      /** The verdict a claim's row already holds, as the outcome of the run that gave it. */
      const givenOn = (
        row: StoredTriage | undefined,
      ): Extract<RunOutcome, { _tag: "verdict" }> | undefined => {
        const run = row?.runs.filter((each) => each.verdict !== null).at(-1);
        return run === undefined || run.verdict === null
          ? undefined
          : {
              _tag: "verdict",
              verdict: run.verdict,
              cause: run.cause,
              reason: run.reason ?? "",
            };
      };

      /**
       * Settles a claim, and never leaves it `running` with no check behind it (round
       * graphids): when storing what the triager answered fails, whatever the reason, that
       * is logged and the claim is recorded pending without its links, so its card offers
       * Re-triage, Mark valid and Dismiss. Only a database that takes neither write leaves
       * it for the next start.
       */
      const settle = (
        targetId: string,
        triageId: string,
        outcome: RunOutcome,
      ) =>
        withStore(targetId, (store) =>
          store.settleTriage(triageId, settlementOf(outcome)),
        ).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            const failure = Cause.squash(cause);
            const why = (
              failure instanceof Error ? failure.message : String(failure)
            ).replace(/[\s.]+$/, "");
            return Effect.andThen(
              Effect.logError(
                "a triage's outcome could not be stored; the claim is recorded pending without its links",
                { targetId, triageId, cause },
              ),
              withStore(targetId, (store) =>
                store.settleTriage(
                  triageId,
                  {
                    status: "pending",
                    cause: "triager_failed",
                    reason: `${
                      outcome._tag === "verdict"
                        ? `The triager answered ${outcome.verdict === "couldnt_check" ? "that it could not check it" : outcome.verdict} (${outcome.reason}), and bit`
                        : `The check gave no verdict (${outcome.reason}), and bit`
                    } could not store the claim as it was sent: ${why}. It is kept without its asset links, node and addressed questions.`,
                  },
                  why,
                ),
              ),
            );
          }),
        );

      /** The whole first triage of one claim: the run, then the one settlement. */
      const first = (targetId: string, triageId: string, flight: Flight) =>
        Effect.gen(function* () {
          const row = yield* withStore(targetId, (store) =>
            store.triage(triageId),
          );
          flight.attemptId ??= row?.attemptId;
          // A verdict it already has, from a check whose outcome could not be stored (round
          // graphids), is stored now: no second triager is spent on it.
          const before = givenOn(row);
          if (before !== undefined)
            return yield* settle(targetId, triageId, before);
          const run = yield* Effect.forkChild(
            runTriager(targetId, triageId, "call"),
          );
          flight.run = run;
          // A cut that landed before there was a run to interrupt is honoured now (F4
          // review 1, N6): the flight carries it, and the run is stopped at once.
          if (flight.cut !== undefined) yield* Fiber.interrupt(run);
          const exit = yield* Fiber.await(run);
          /*
           * A run that was cut gave no verdict — unless it already had (F4 review 1, N6):
           * `submit_verdict` writes the verdict on the run's row before this run reads it
           * back, and a cut inside that moment (the grace after the verdict) left the
           * claim pending beside a run that says valid or dismissed. The row is the
           * triager's word, so it stands.
           */
          const given = Exit.isSuccess(exit)
            ? undefined
            : givenOn(
                yield* withStore(targetId, (store) => store.triage(triageId)),
              );
          const outcome: RunOutcome = Exit.isSuccess(exit)
            ? exit.value
            : (given ?? {
                _tag: "none",
                cause: "triager_failed",
                reason:
                  flight.cut ??
                  "the check was stopped before it gave a verdict",
              });
          const result = yield* settle(targetId, triageId, outcome);
          yield* Effect.logInfo("a positive was triaged", {
            targetId,
            triageId,
            outcome:
              outcome._tag === "verdict" ? outcome.verdict : outcome.cause,
            recorded: result._tag,
          });
          return result;
        }).pipe(
          Effect.mapError(
            (failure) =>
              new TriageUnavailable({
                detail: `the triage of this positive could not be recorded: ${failure.message}`,
              }),
          ),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              flights.delete(triageId);
              if (Exit.isSuccess(exit)) {
                yield* Deferred.succeed(flight.done, exit.value);
                yield* settled(targetId, exit.value.intentId);
                return;
              }
              const failure = Cause.findErrorOption(exit.cause);
              yield* Deferred.fail(
                flight.done,
                Option.isSome(failure)
                  ? failure.value
                  : new TriageUnavailable({
                      detail:
                        "the triage of this positive was interrupted before it was recorded; it is recorded when the server next starts",
                    }),
              );
            }),
          ),
        );

      const check: Triage["Service"]["check"] = (
        targetId,
        triageId,
        attemptId,
      ) =>
        Effect.suspend(() => {
          const flying = flights.get(triageId);
          if (flying !== undefined) return Deferred.await(flying.done);
          const flight: Flight = {
            targetId,
            attemptId,
            run: undefined,
            cut: undefined,
            done: Deferred.makeUnsafe<TriageSettled, TriageUnavailable>(),
          };
          flights.set(triageId, flight);
          return Effect.andThen(
            Effect.forkIn(first(targetId, triageId, flight), layerScope),
            Deferred.await(flight.done),
          );
        });

      /**
       * Cuts every first triage of one attempt short, with why. A flight whose run has not
       * been forked yet is marked all the same: `first` stops that run as soon as there is
       * one (F4 review 1, N6).
       */
      const cut = (attemptId: string, why: string) =>
        Effect.suspend(() => {
          const running = [...flights.values()].filter(
            (flight) => flight.attemptId === attemptId,
          );
          return Effect.forEach(
            running,
            (flight) => {
              flight.cut ??= why;
              return flight.run === undefined
                ? Effect.void
                : Fiber.interrupt(flight.run);
            },
            { discard: true },
          );
        });

      /** One re-check of a pending claim, to its settlement. */
      const recheck = (
        targetId: string,
        triageId: string,
        trigger: Exclude<TriageTrigger, "call">,
        started: Deferred.Deferred<void>,
      ) =>
        Effect.gen(function* () {
          const outcome = yield* runTriager(
            targetId,
            triageId,
            trigger,
            Deferred.succeed(started, undefined),
          );
          // A run that never opened its row answers here too.
          yield* Deferred.succeed(started, undefined);
          const resolution =
            outcome._tag === "none"
              ? ({
                  status: "pending",
                  cause: outcome.cause,
                  reason: outcome.reason,
                } as const)
              : outcome.verdict === "valid"
                ? ({
                    status: "valid",
                    decidedBy: "triager",
                    reason: outcome.reason,
                  } as const)
                : outcome.verdict === "dismissed"
                  ? ({
                      status: "dismissed",
                      decidedBy: "triager",
                      reason: outcome.reason,
                    } as const)
                  : ({
                      status: "pending",
                      cause: outcome.cause ?? "proxy_unreachable",
                      reason: outcome.reason,
                    } as const);
          const resolved = yield* Effect.result(
            withStore(targetId, (store) =>
              store.resolvePendingTriage(triageId, resolution),
            ),
          );
          if (resolved._tag === "Failure") {
            // Settled meanwhile by the operator: their decision stands.
            yield* Effect.logInfo(
              "a re-triage's result was not recorded: the claim was settled meanwhile",
              { triageId, detail: resolved.failure.message },
            );
            return;
          }
          yield* Effect.logInfo("a pending positive was re-triaged", {
            targetId,
            triageId,
            trigger,
            status: resolved.success.status,
          });
          yield* settled(targetId, resolved.success.intentId);
        }).pipe(
          Effect.ensuring(
            Effect.andThen(
              Deferred.succeed(started, undefined),
              Effect.sync(() => {
                rechecks.delete(triageId);
              }),
            ),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("a re-triage failed", { triageId, cause }),
          ),
        );

      const retriage: Triage["Service"]["retriage"] = <E = never>(
        targetId: string,
        triageId: string,
        trigger: Exclude<TriageTrigger, "call">,
        announced?: Effect.Effect<unknown, E>,
      ): Effect.Effect<void, TriageUnavailable | E> =>
        Effect.suspend(() => {
          // Taken with no yield between the look and the mark, so of two requests for one
          // claim exactly one goes on (F4 review 1, N3).
          if (
            rechecks.has(triageId) ||
            flights.has(triageId) ||
            requested.has(triageId)
          )
            return Effect.fail<TriageUnavailable | E>(
              new TriageUnavailable({
                detail: "A check of this positive is already running.",
                busy: true,
              }),
            );
          requested.add(triageId);
          const go: Effect.Effect<void, TriageUnavailable | E> = Effect.gen(
            function* () {
              // The caller's record of the request, for the one check that will run.
              if (announced !== undefined) yield* announced;
              const started = yield* Deferred.make<void>();
              const fiber = yield* Effect.forkIn(
                recheck(targetId, triageId, trigger, started),
                layerScope,
              );
              rechecks.set(triageId, fiber);
              requested.delete(triageId);
              yield* Deferred.await(started);
            },
          );
          return go.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                requested.delete(triageId);
              }),
            ),
          );
        });

      const decided: Triage["Service"]["decided"] = (input) =>
        Effect.gen(function* () {
          const running = rechecks.get(input.triageId);
          if (running !== undefined) yield* Fiber.interrupt(running);
          yield* settled(input.targetId, input.intentId);
        });

      const begin: Triage["Service"]["begin"] = Effect.gen(function* () {
        const targets = yield* fleet
          .targets()
          .pipe(Effect.orElseSucceed(() => []));
        for (const target of targets) {
          if (target.archivedAt !== undefined) continue;
          const targetId = target.targetId;
          // Unavailable (folder gone, migration failed): the UI says so; nothing to pick up.
          if (!(yield* readyForPickup(fleet, targetId))) continue;
          yield* Effect.gen(function* () {
            const left = yield* withStore(targetId, (store) =>
              store.interruptedTriages(targetId),
            );
            // A claim the stop caught mid-triage is recorded now, as awaiting a check; one
            // whose verdict was given and never stored, with that verdict. Each on its own
            // (round graphids): one that cannot be settled never keeps the others waiting.
            const interrupted: string[] = [];
            const told = new Set<string>();
            // The newest first: of a claim and its resent copy, both left running, the copy
            // is recorded and the claim is then closed beside it (round graphids, R1-L2).
            for (const triageId of [...left.running].reverse())
              yield* Effect.gen(function* () {
                const row = yield* withStore(targetId, (store) =>
                  store.triage(triageId),
                );
                const given = givenOn(row);
                if (given === undefined) interrupted.push(triageId);
                if (row !== undefined) told.add(row.intentId);
                // The worker sent it again meanwhile, and that copy is recorded: this one
                // is closed beside it, never stored a second time.
                if (given?.verdict === "valid") {
                  const recorded = yield* withStore(targetId, (store) =>
                    store.voidResentTriage(triageId),
                  );
                  if (recorded !== undefined) {
                    yield* Effect.logInfo(
                      "a claim a stopped server left running was closed: its resent copy is recorded",
                      { targetId, triageId, observationId: recorded },
                    );
                    return;
                  }
                }
                yield* settle(
                  targetId,
                  triageId,
                  given ?? {
                    _tag: "none",
                    cause: "triager_failed",
                    reason: RUN_STOPPED_BY_SERVER,
                  },
                );
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(
                    "a claim a stopped server left running could not be settled; the others are picked up",
                    { targetId, triageId, cause },
                  ),
                ),
              );
            // One automatic re-triage each, and only for what the stop interrupted.
            const again = yield* withStore(targetId, (store) =>
              store.autoRetriageable([...interrupted, ...left.retriage]),
            );
            for (const triageId of again)
              yield* retriage(targetId, triageId, "restart").pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "a claim's automatic re-triage could not be started; it stays pending for the operator",
                    { targetId, triageId, cause },
                  ),
                ),
              );
            if (left.running.length > 0 || again.length > 0)
              yield* Effect.logInfo(
                "triage left by a stopped server was picked up",
                {
                  targetId,
                  settled: left.running.length,
                  retriaged: again.length,
                },
              );
            // Every intent a triage holds is looked at once: a settlement the dead
            // process recorded and never acted on is acted on now.
            const held = yield* withStore(targetId, (store) =>
              store.triageHeldIntents(targetId, LEAVE_KINDS),
            );
            for (const intentId of new Set([...told, ...held]))
              yield* settled(targetId, intentId);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                "a target's interrupted triage could not be picked up",
                { targetId, cause },
              ),
            ),
          );
        }
      });

      // An attempt that settled takes its running triage with it.
      if (Option.isSome(settlements))
        yield* Effect.forkScoped(
          Stream.runForEach(
            Stream.fromPubSub(settlements.value.published),
            (attempt) =>
              cut(
                attempt.attemptId,
                `its worker's attempt ended (${attempt.status}) while the triager ran`,
              ),
          ),
        );
      // And so does a wind-down's request to it.
      if (Option.isSome(cuts))
        yield* Effect.forkScoped(
          Stream.runForEach(Stream.fromPubSub(cuts.value.published), (asked) =>
            cut(asked.attemptId, asked.why),
          ),
        );
      return Triage.of({
        check,
        verdictGiven: (runId) =>
          Effect.suspend(() => {
            const given = verdicts.get(runId);
            return given === undefined
              ? Effect.void
              : Effect.asVoid(Deferred.succeed(given, undefined));
          }),
        proxyNotLookedUp: lookups.refuse,
        retriage,
        decided,
        checking: (triageId) =>
          flights.has(triageId) ||
          rechecks.has(triageId) ||
          requested.has(triageId),
        begin,
        budgetMs,
      });
    }),
  );

/** The publisher half of {@link TriageCuts}, for a caller that only announces. */
export const publishTriageCut = (
  cuts: Option.Option<TriageCuts["Service"]>,
  cut: {
    readonly targetId: string;
    readonly attemptId: string;
    readonly why: string;
  },
): Effect.Effect<void> =>
  Option.isSome(cuts)
    ? Effect.asVoid(PubSub.publish(cuts.value.published, cut))
    : Effect.void;
