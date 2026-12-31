/**
 * The triage service against a scripted harness and a real target file (findings loop F4):
 * every verdict path, the budget, a session that fails, one triage per operation id however
 * many calls wait on it, a triage cut short by a stop or a wind-down, the operator's
 * Re-triage, and what a stopped server left — one automatic re-triage, never two.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESULT_TRIAGE_RULES, sessionPermissions } from "@bit/prompts";
import type { SessionPermissions } from "@bit/prompts";

import { TRIAGE_BUDGET_MS, type TriageUnavailable } from "./triageApi";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  ManagedRuntime,
  PubSub,
  Redacted,
} from "effect";

import { reportingProbe } from "../errors/fixtures/reportingProbe";
import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import type { MessageEntry } from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import type { OperatorMcpServers } from "../harness/operatorMcp";
import { PI_DRIVER, type DriverKind } from "../harness/identity";
import { STUB_INSTANCE, stubHarness } from "../harness/stubHarness";
import { HarnessResolver } from "../harness/resolver";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { startRecorder } from "../errors/recorder";
import { initErrorReporting, reportingLogger } from "../errors/reporting";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  callerScopeOf,
  operatorScope,
  type AttemptCaller,
  type ObservationStore,
} from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { RUN_STOPPED_BY_SERVER } from "../persistence/triageStore";
import {
  AttemptSettlements,
  LoopSignals,
  TriageCuts,
  type LoopSignal,
} from "./steering";
import type { VerdictAsked } from "./proxyLookup";
import { WorkerEndpoints } from "./supervisor";
import {
  checkerInstances,
  noProxyToolReason,
  Triage,
  triageLayer,
} from "./triage";

const TARGET = "acme";
const GOAL = "goal_1";
const INTENT = "intent-1";

const scratches: string[] = [];
afterEach(() => {
  // Left for the system's own /tmp cleaning: a test file never deletes recursively here.
  scratches.length = 0;
});

/** What the scripted triager does when it is sent its one message. */
type Script =
  | {
      readonly _tag: "verdict";
      readonly verdict: "valid" | "dismissed" | "couldnt_check";
      readonly reason: string;
      readonly cause?: "proxy_unreachable" | "request_not_found";
      /**
       * How long its turn goes on after the verdict — a model's last sentence — before it
       * ends. `"never"`: it does not end by itself. Absent: it ends at once.
       */
      readonly lastWords?: number | "never";
    }
  /** Its turn ends and it never called the tool. */
  | { readonly _tag: "silent" }
  /** It never ends its turn: only the budget, or a stop, ends the run. */
  | { readonly _tag: "hang" };

interface Recorder {
  readonly created: {
    readonly sessionId: string;
    readonly title: string;
    readonly model: string;
    readonly permissions: SessionPermissions | undefined;
    readonly systemPrompt: string | undefined;
    readonly options: unknown;
  }[];
  readonly registrations: { readonly url: string; readonly bearer: string }[];
  readonly prompts: string[];
  readonly ended: string[];
  readonly interrupted: string[];
  /** A session's turn ending and its session being ended, in the order they happened. */
  readonly order: string[];
}

/** A harness's refusal: a provider that will not take the key, say (er fix 1, M3). */
const refusedBy = (operation: string) =>
  new HarnessTransportError({
    operation,
    status: 401,
    tag: undefined,
    detail: "scripted: the provider refused the key (expired)",
    cause: undefined,
  });

const world = (options?: {
  readonly script?: Script[];
  readonly budgetMs?: number;
  /** How long a triager that gave its verdict is given to end its own turn. */
  readonly lastWordsMs?: number;
  /** What the instance's configuration lists of the operator's MCP servers (Follow-ups E, 3b). */
  readonly registered?: OperatorMcpServers;
  /** What every triager session's messages hold (Follow-ups F, A): none by default. */
  readonly messages?: readonly MessageEntry[];
  /** The instance's harness driver (Follow-ups M, item 5): the stub's own by default. */
  readonly driver?: DriverKind;
  /**
   * A fleet an earlier world set up: this one is the next start of the same server, so
   * nothing is registered or seeded again (er, R1-L2).
   */
  readonly root?: string;
  /** The harness refuses the triager's session, or its one message (er fix 1, M3). */
  readonly refuse?: "open" | "prompt";
  /** Loggers installed beside the world's own, as `main.ts` installs the reporter's. */
  readonly loggers?: Layer.Layer<never>;
}) => {
  const scratch = mkdtempSync(join(tmpdir(), "bit-triage-"));
  scratches.push(scratch);
  const root = options?.root ?? join(scratch, "fleet");
  const workspace = join(scratch, "work");
  mkdirSync(workspace, { recursive: true });
  const script = [...(options?.script ?? [])];
  const recorder: Recorder = {
    created: [],
    registrations: [],
    prompts: [],
    ended: [],
    interrupted: [],
    order: [],
  };
  const signals: LoopSignal[] = [];
  /** Each session's bearer, and whether its turn has ended. */
  const idle = new Map<string, Deferred.Deferred<void>>();
  const bearers = new Map<string, string>();
  /** Set by the layer below: the scripted triager's way to its one tool. */
  const submit: {
    run?: (
      bearer: string,
      verdict: Extract<Script, { _tag: "verdict" }>,
    ) => Effect.Effect<void>;
  } = {};

  /** Read at each triage, so a test can register or remove the server between two. */
  const registration: { current: OperatorMcpServers } = {
    current: options?.registered ?? {
      _tag: "listed",
      names: ["proxy"],
      file: "/test/.claude.json",
    },
  };
  const harness = stubHarness({
    instance:
      options?.driver === undefined
        ? STUB_INSTANCE
        : { ...STUB_INSTANCE, driver: options.driver },
    operatorMcpServers: Effect.sync(() => registration.current),
    // Only a session this harness created has messages, as with a real harness: a guard
    // that read another session id would find none (Follow-ups F review 1, n1, G6).
    messages: (sessionId) =>
      recorder.created.some((created) => created.sessionId === sessionId)
        ? Effect.succeed(options?.messages ?? [])
        : Effect.fail(
            new HarnessTransportError({
              operation: "session.messages",
              status: 404,
              tag: undefined,
              detail: `no session ${sessionId}`,
              cause: undefined,
            }),
          ),
    createSession: (input) =>
      options?.refuse === "open"
        ? Effect.fail(refusedBy("session.create"))
        : Effect.sync(() => {
            const id = input.sessionId ?? "ses_none";
            recorder.created.push({
              sessionId: id,
              title: input.title,
              model: input.model,
              permissions: input.permissions,
              systemPrompt: input.systemPrompt,
              options: input.options,
            });
            idle.set(id, Deferred.makeUnsafe<void>());
            return { id };
          }),
    registerMcpServer: (sessionId, _name, config) =>
      Effect.sync(() => {
        const bearer = Redacted.value(
          config.headers.authorization ?? Redacted.make(""),
        ).replace(/^Bearer /u, "");
        bearers.set(sessionId, bearer);
        recorder.registrations.push({ url: config.url, bearer });
      }),
    prompt: (sessionId, text) =>
      Effect.gen(function* () {
        if (options?.refuse === "prompt")
          return yield* refusedBy("session.prompt");
        recorder.prompts.push(text);
        const next = script.shift() ?? { _tag: "silent" as const };
        const done = idle.get(sessionId);
        if (next._tag === "hang") return { delivered: true };
        const turnEnds =
          done === undefined
            ? Effect.void
            : Effect.andThen(
                Effect.sync(() => {
                  recorder.order.push(`idle:${sessionId}`);
                }),
                Deferred.succeed(done, undefined),
              );
        if (next._tag === "verdict" && submit.run !== undefined)
          yield* Effect.forkDetach(
            Effect.andThen(
              submit.run(bearers.get(sessionId) ?? "", next),
              next.lastWords === "never"
                ? Effect.void
                : Effect.andThen(
                    Effect.sleep(Duration.millis(next.lastWords ?? 0)),
                    turnEnds,
                  ),
            ),
          );
        else yield* turnEnds;
        return { delivered: true };
      }),
    waitForIdle: (sessionId) => {
      const done = idle.get(sessionId);
      return done === undefined ? Effect.void : Deferred.await(done);
    },
    interruptSession: (sessionId) =>
      Effect.sync(() => {
        recorder.interrupted.push(sessionId);
        return true;
      }),
    endSession: (session) =>
      Effect.sync(() => {
        recorder.ended.push(session.id);
        recorder.order.push(`ended:${session.id}`);
      }),
  });

  const fleet = FleetStore.layer(fleetRootsAt(root));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const hubs = Layer.mergeAll(
    LoopSignals.layer,
    AttemptSettlements.layer,
    TriageCuts.layer,
    McpCredentials.layer,
  );
  const layer = triageLayer({
    budgetMs: options?.budgetMs ?? 5_000,
    // Short unless a test is about it: a scripted triager that never ends its turn would
    // hold every verdict for the real bound.
    lastWordsMs: options?.lastWordsMs ?? 200,
  }).pipe(
    Layer.provideMerge(hubs),
    Layer.provideMerge(stores),
    Layer.provideMerge(fleet),
    Layer.provideMerge(HarnessResolver.fromHarnesses([harness])),
    Layer.provide(
      Layer.succeed(
        WorkerEndpoints,
        WorkerEndpoints.of({
          urls: Effect.succeed({
            mcp: "http://bit.test/mcp",
            plannerMcp: "http://bit.test/planner/mcp",
            fallbackMcp: "http://bit.test/fallback/mcp",
            evaluatorMcp: "http://bit.test/evaluator/mcp",
            workerEvaluatorMcp: "http://bit.test/worker-evaluator/mcp",
            challengerMcp: "http://bit.test/challenger/mcp",
            butlerMcp: "http://bit.test/butler/mcp",
            triagerMcp: "http://bit.test/triager/mcp",
            reviewerMcp: "http://bit.test/reviewer/mcp",
            goalMcp: "http://bit.test/goal/mcp",
            importerMcp: "http://bit.test/importer/mcp",
          }),
        }),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(
    options?.loggers === undefined
      ? layer
      : layer.pipe(Layer.provideMerge(options.loggers)),
  );

  const inStore = <A, E>(
    use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
  ) =>
    runtime.runPromise(
      Effect.flatMap(TargetStores, (targets) =>
        withTargetStore(targets, TARGET, use),
      ).pipe(Effect.orDie),
    );

  const ready = runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      if (options?.root === undefined)
        yield* registry.register({
          targetId: TARGET,
          name: "Acme",
          scopeNote: "the local fixture only",
          workspacePath: workspace,
        });
      yield* registry.migrateFleet();
      if (options?.root === undefined) yield* seedEveryTargetsTestAgents;
      const targets = yield* TargetStores;
      const credentials = yield* McpCredentials;
      const triage = yield* Triage;
      // The scripted triager's `submit_verdict`: its bearer resolved to its run, the
      // verdict written onto that run, and the service told — as the endpoint does.
      submit.run = (bearer, verdict) =>
        Effect.gen(function* () {
          const grant = yield* credentials.resolve(bearer);
          if (grant === undefined || grant._tag !== "triager") return;
          yield* withTargetStore(targets, TARGET, (store) =>
            store.recordTriageVerdict(grant, {
              observationId: grant.triageId,
              verdict: verdict.verdict,
              reason: verdict.reason,
              cause: verdict.cause ?? null,
            }),
          );
          yield* triage.verdictGiven(grant.runId);
        }).pipe(Effect.orDie);
      const bus = yield* LoopSignals;
      // Subscribed before anything is published: the stream's own scope lives as long as
      // this detached fiber, not as long as this setup.
      const listening = yield* Deferred.make<void>();
      yield* Effect.forkDetach(
        Effect.scoped(
          Effect.gen(function* () {
            const heard = yield* PubSub.subscribe(bus.published);
            yield* Deferred.succeed(listening, undefined);
            return yield* Effect.forever(
              Effect.map(PubSub.take(heard), (signal) => {
                signals.push(signal);
              }),
            );
          }),
        ),
      );
      yield* Deferred.await(listening);
      // A restart's world has its target's goal from the first start, or no target at all.
      if (options?.root !== undefined) return;
      yield* withTargetStore(targets, TARGET, (store) =>
        Effect.gen(function* () {
          yield* openStartedGoal(
            store,
            { callerScope: operatorScope(TARGET), targetId: TARGET },
            {
              operationId: "op_goal",
              goalId: GOAL,
              title: "Account isolation.",
            },
          );
          yield* store.seedAttempt({
            targetId: TARGET,
            goalId: GOAL,
            goal: "Account isolation.",
            intentId: INTENT,
            question: "Can one account list another's invoices?",
            attemptId: "att-1",
            workerId: "worker-1",
            harnessInstanceId: STUB_INSTANCE.instanceId,
            providerId: "scripted",
            modelId: "model",
            modelOptions: null,
            harnessSessionId: "ses_att-1",
            chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
          });
        }),
      );
    }).pipe(Effect.scoped, Effect.orDie),
  );

  const caller: AttemptCaller = {
    _tag: "attempt",
    callerScope: callerScopeOf({
      _tag: "attempt",
      targetId: TARGET,
      attemptId: "att-1",
    }),
    targetId: TARGET,
    intentId: INTENT,
    attemptId: "att-1",
    harnessSessionId: "ses_att-1",
    workerId: "worker-1",
    attemptFence: 0,
  };

  const claim = (operationId: string) =>
    multiCaseInput({
      operationId,
      outcome: "positive",
      requests: [
        { caidoId: "5010", kind: "sent" },
        {
          caidoId: "4991",
          kind: "referenced",
          whyNotReplayed: "it deletes the cart",
        },
      ],
    });

  /** A claim begun, as the worker's tool call begins it. */
  const begin = async (operationId: string) => {
    const begun = await inStore((store) =>
      store.beginTriage(caller, claim(operationId)),
    );
    if (begun._tag !== "started") throw new Error(`not started: ${begun._tag}`);
    return begun.triageId;
  };

  const check = (triageId: string, attemptId?: string) =>
    runtime.runPromise(
      Effect.flatMap(Triage, (triage) =>
        Effect.result(triage.check(TARGET, triageId, attemptId)),
      ),
    );

  return {
    root,
    runtime,
    ready,
    recorder,
    signals,
    inStore,
    begin,
    check,
    claim,
    caller,
    idle,
    registration,
  };
};

const eventually = async (
  holds: () => boolean | Promise<boolean>,
  ms = 3_000,
) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await holds()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return holds();
};

describe("a triager session the harness refuses is reported (er fix 1, M3)", () => {
  for (const refuse of ["open", "prompt"] as const) {
    test(`refused at ${refuse}: one warning, tagged source: harness and the instance, with the refusal`, async () => {
      const probe = await reportingProbe();
      try {
        const each = world({ refuse, loggers: probe.layer });
        await each.ready;
        const triageId = await each.begin(`op-refused-${refuse}`);
        await each.check(triageId);
        const events = await probe.events();
        expect(events).toHaveLength(1);
        expect(events[0]?.["level"]).toBe("warning");
        expect(events[0]?.["tags"]).toMatchObject({
          source: "harness",
          instance: STUB_INSTANCE.instanceId,
        });
        expect(JSON.stringify(events[0])).toContain(
          "the provider refused the key",
        );
        await each.runtime.dispose();
      } finally {
        await probe.close();
      }
    });
  }
});

describe("a positive's triage, in its call", () => {
  test("valid: one fresh session that is given only the claim and its citations, on its own credential and endpoint; the observation is recorded; everything of the run is closed", async () => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "valid",
          reason: "5010 returns account B's totals for alice's token.",
        },
      ],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    expect(settled._tag).toBe("Success");
    if (settled._tag !== "Success") throw new Error("unreachable");
    expect(settled.success._tag).toBe("recorded");
    if (settled.success._tag !== "recorded") throw new Error("unreachable");
    expect(settled.success.result.triage?.status).toBe("valid");

    // One session, read-only on Claude Code, with the role's own protocol and no task.
    expect(each.recorder.created).toHaveLength(1);
    const session = each.recorder.created[0];
    expect(session?.permissions).toEqual(sessionPermissions("triager"));
    expect(session?.title).toBe(`Triage · ${triageId}`);
    expect(session?.systemPrompt).toContain("You are a triager of bit");
    expect(session?.systemPrompt).toContain("HOW THIS SESSION WORKS");
    expect(session?.systemPrompt).not.toContain("bit_read_task");
    expect(session?.systemPrompt).not.toContain("FACTS ABOUT THIS TARGET");
    // The default pill: no Haiku and no GLM Flash here, so the first model of the first
    // instance — at low thinking, which that model offers.
    expect(session?.model).toBe("scripted/model");
    expect(session?.options).toEqual([{ id: "effort", value: "low" }]);

    // Its one message: the claim, its conditions and the cited ids — and nothing else of
    // the worker's (its interpretation, limitations and open questions stay out).
    expect(each.recorder.prompts).toHaveLength(1);
    const message = each.recorder.prompts[0] ?? "";
    const sent = each.claim("op-1");
    expect(message.startsWith('<bit_message kind="triage-claim">')).toBe(true);
    expect(message).toContain(`Its id is ${triageId}`);
    expect(message).toContain(`Claim: ${sent.testedClaim}`);
    expect(message).toContain(
      "- 5010 — cited as sent in this attempt (the worker's word)",
    );
    expect(message).toContain(
      "- 4991 — referenced: it existed already and was not replayed (it deletes the cart)",
    );
    expect(message).toContain("Case case-saturate");
    expect(message).not.toContain(sent.interpretation);
    for (const dimension of sent.untestedDimensions)
      expect(message).not.toContain(dimension);

    // Registered against the triager's endpoint only, and its credential is gone.
    expect(each.recorder.registrations.map((each) => each.url)).toEqual([
      "http://bit.test/triager/mcp",
    ]);
    const live = await each.runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) => credentials.size),
    );
    expect(live).toBe(0);
    expect(each.recorder.ended).toEqual([session?.sessionId ?? ""]);

    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("valid");
    expect(row?.runs).toHaveLength(1);
    expect(row?.runs[0]).toMatchObject({
      trigger: "call",
      verdict: "valid",
      instanceId: STUB_INSTANCE.instanceId,
      model: "scripted/model",
      thinking: "low",
    });
    expect(row?.runs[0]?.endedAt).not.toBeNull();
    // The chain is told, whatever the verdict.
    expect(
      await eventually(() =>
        each.signals.some(
          (signal) =>
            signal._tag === "triageSettled" && signal.intentId === INTENT,
        ),
      ),
    ).toBe(true);
    await each.runtime.dispose();
  });

  test("dismissed: nothing is recorded and the triager's reason comes back with which dismissal it is", async () => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "dismissed",
          reason: "5010 is alice reading her own summary.",
        },
      ],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    expect(
      settled._tag === "Success" ? settled.success : undefined,
    ).toMatchObject({
      _tag: "dismissed",
      reason: "5010 is alice reading her own summary.",
      dismissal: 1,
    });
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toEqual([]);
    await each.runtime.dispose();
  });

  test("couldn't check: recorded pending under the cause the triager named", async () => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "couldnt_check",
          reason: "caido_get_request failed: connection refused.",
          cause: "proxy_unreachable",
        },
      ],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
    });
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
      reason: "caido_get_request failed: connection refused.",
    });
    await each.runtime.dispose();
  });

  test("a session that ends without a verdict: recorded pending, triager failed", async () => {
    const each = world({ script: [{ _tag: "silent" }] });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "triager_failed",
    });
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.runs[0]).toMatchObject({
      verdict: null,
      cause: "triager_failed",
    });
    expect(row?.runs[0]?.reason).toContain("ended without a verdict");
    await each.runtime.dispose();
  });

  test("a session that ends without a verdict after a refused tool call: the reason names the call and quotes the refusal (round goaldef, part D)", async () => {
    const denied =
      "Permission to use mcp__caido__caido_get_request has been denied because Claude Code is running in don't ask mode.";
    const each = world({
      script: [{ _tag: "silent" }],
      messages: [
        {
          type: "assistant",
          text: "",
          error: undefined,
          model: undefined,
          at: undefined,
          parts: [
            {
              _tag: "toolCall",
              callId: "c1",
              tool: "mcp__caido__caido_get_request",
              input: '{"ids":["12"]}',
            },
          ],
        },
        {
          type: "user",
          text: "",
          error: undefined,
          model: undefined,
          at: undefined,
          parts: [
            {
              _tag: "toolResult",
              callId: "c1",
              tool: undefined,
              output: denied,
              failed: true,
            },
          ],
        },
      ],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.runs[0]?.cause).toBe("triager_failed");
    expect(row?.runs[0]?.reason).toContain("ended without a verdict");
    expect(row?.runs[0]?.reason).toContain(
      `its last tool call (mcp__caido__caido_get_request) was refused or failed: "${denied}"`,
    );
    await each.runtime.dispose();
  });

  test("the budget: a triager that gives no verdict in time is interrupted and the positive is recorded pending, timed out", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 150 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const started = Date.now();
    const settled = await each.check(triageId);
    expect(Date.now() - started).toBeLessThan(2_000);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "timed_out",
    });
    const session = each.recorder.created[0]?.sessionId ?? "";
    expect(each.recorder.interrupted).toEqual([session]);
    expect(each.recorder.ended).toEqual([session]);
    // The default budget is under five minutes: the floor either harness holds a silent
    // tool call to without bit's own raise.
    expect(TRIAGE_BUDGET_MS).toBeLessThan(300_000);
    await each.runtime.dispose();
  });

  test("a triager whose definition is not loaded: recorded pending, triager failed, and no session is opened", async () => {
    const each = world({ script: [] });
    await each.ready;
    await each.inStore((store) =>
      Effect.flatMap(store.agentSet(TARGET), (set) =>
        store.saveAgentSet({
          targetId: TARGET,
          folder: set?.folder ?? "/test",
          loadedAt: 2,
          agents: (set?.agents ?? []).filter(
            (agent) => agent.role !== "triager",
          ),
          problems: [],
          error: undefined,
        }),
      ),
    );
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage?.cause).toBe("triager_failed");
    expect(each.recorder.created).toEqual([]);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.reason).toContain("triager");
    await each.runtime.dispose();
  });
});

describe("a triager with no proxy read tool is not started (Follow-ups E, item 3b)", () => {
  const NONE: OperatorMcpServers = {
    _tag: "listed",
    names: [],
    file: "/home/op/.pi/agent/mcp.json",
  };

  test("an instance whose configuration registers no MCP server of the operator's: no run, no session, and the positive is recorded couldn't-check · proxy_unreachable at once, saying where to register one", async () => {
    const each = world({
      registered: NONE,
      script: [{ _tag: "verdict", verdict: "valid", reason: "never asked" }],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const started = Date.now();
    const settled = await each.check(triageId);
    const took = Date.now() - started;
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
    });
    expect(each.recorder.created).toEqual([]);
    expect(each.recorder.prompts).toEqual([]);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
      reason: noProxyToolReason(
        STUB_INSTANCE.displayName,
        STUB_INSTANCE.instanceId,
        NONE.file,
      ),
    });
    expect(row?.runs).toEqual([]);
    // Not a turn of a model's: well under the budget, never minutes.
    expect(took).toBeLessThan(TRIAGE_BUDGET_MS / 10);
    await each.runtime.dispose();
  });

  test("a registered server, whatever its name, starts the triager as before", async () => {
    const each = world({
      registered: { _tag: "listed", names: ["anything"], file: "/x/mcp.json" },
      script: [{ _tag: "verdict", verdict: "valid", reason: "reproduced" }],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    await each.check(triageId);
    expect(each.recorder.created).toHaveLength(1);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("valid");
    await each.runtime.dispose();
  });

  test("a configuration bit cannot read is not taken for none: the triager is started", async () => {
    const each = world({
      registered: { _tag: "unknown", reason: "/x/mcp.json is not JSON" },
      script: [{ _tag: "verdict", verdict: "valid", reason: "reproduced" }],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    await each.check(triageId);
    expect(each.recorder.created).toHaveLength(1);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("valid");
    await each.runtime.dispose();
  });

  test("Re-triage asks again: still none leaves it pending with no session; once the operator registers one, a triager checks it", async () => {
    const each = world({
      registered: NONE,
      script: [{ _tag: "verdict", verdict: "valid", reason: "reproduced" }],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    await each.check(triageId);
    const again = () =>
      each.runtime.runPromise(
        Effect.flatMap(Triage, (triage) =>
          Effect.result(triage.retriage(TARGET, triageId, "operator")),
        ),
      );

    each.signals.length = 0;
    expect((await again())._tag).toBe("Success");
    expect(
      await eventually(() =>
        each.signals.some((signal) => signal._tag === "triageSettled"),
      ),
    ).toBe(true);
    expect(each.recorder.created).toEqual([]);
    expect(await each.inStore((store) => store.triage(triageId))).toMatchObject(
      { status: "pending", cause: "proxy_unreachable", runs: [] },
    );

    each.registration.current = {
      _tag: "listed",
      names: ["proxy"],
      file: NONE.file,
    };
    expect((await again())._tag).toBe("Success");
    expect(
      await eventually(async () => {
        const row = await each.inStore((store) => store.triage(triageId));
        return row?.status === "valid";
      }),
    ).toBe(true);
    expect(each.recorder.created).toHaveLength(1);
    await each.runtime.dispose();
  });
});

describe("a result's triage (findings loop F5)", () => {
  test("the triager is sent the intent's own statement, word for word, with the rule that it is fixed — whatever the worker's reason says (F5 review 1, F2)", async () => {
    const STATEMENT =
      "GET /api/limits documents a limit of 30 requests per minute, counted per account, and the lab enforces that limit.";
    const NARROWED =
      "Confirmed, rescoped to the claim the requests actually show. The enforcement clause is NOT claimed.";
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "dismissed",
          reason:
            "185 shows the documented limit; no cited request shows it enforced.",
        },
      ],
    });
    await each.ready;
    const by: AttemptCaller = {
      ...each.caller,
      callerScope: callerScopeOf({
        _tag: "attempt",
        targetId: TARGET,
        attemptId: "att-fact",
      }),
      intentId: "int-fact",
      attemptId: "att-fact",
      harnessSessionId: "ses_att-fact",
    };
    const triageId = await each.inStore((store) =>
      Effect.gen(function* () {
        yield* store.addIntent(
          { callerScope: operatorScope(TARGET), targetId: TARGET },
          {
            operationId: "op-int-fact",
            goalId: GOAL,
            intentId: "int-fact",
            question:
              "Read the limits route, then send 40 requests in a minute.",
            anchorObservationIds: [],
            addressesDimension: null,
            kind: "fact_check",
            statement: STATEMENT,
          },
        );
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: GOAL,
          goal: "Account isolation.",
          intentId: "int-fact",
          question: "(the intent's own)",
          attemptId: "att-fact",
          workerId: "worker-1",
          harnessInstanceId: STUB_INSTANCE.instanceId,
          providerId: "scripted",
          modelId: "model",
          modelOptions: null,
          harnessSessionId: "ses_att-fact",
          chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
        });
        yield* store.recordObservation(
          by,
          multiCaseInput({
            operationId: "op-obs-fact",
            outcome: "positive",
            testedClaim: "The route documents 30 per minute, per account.",
            requests: [{ caidoId: "185", kind: "sent" }],
          }),
        );
        const begun = yield* store.beginAttemptEnd(by, {
          operationId: "op-end-fact",
          verdict: "positive",
          factCheckResult: "confirmed",
          reason: NARROWED,
        });
        if (begun._tag !== "started")
          throw new Error(`not started: ${begun._tag}`);
        return begun.triageId;
      }),
    );
    const settled = await each.check(triageId, "att-fact");
    expect(settled._tag).toBe("Success");
    if (settled._tag !== "Success") throw new Error("unreachable");
    expect(settled.success._tag).toBe("dismissed");

    expect(each.recorder.prompts).toHaveLength(1);
    const message = each.recorder.prompts[0] ?? "";
    // bit's rules first, then the data: the statement as the intent holds it.
    expect(message).toContain(RESULT_TRIAGE_RULES);
    expect(message).toContain(`The statement, word for word: ${STATEMENT}`);
    expect(message).toContain("The result the worker gave for it: confirmed");
    expect(message).toContain(
      `The worker's reason (its argument, not the claim): ${NARROWED}`,
    );
    expect(message.indexOf(RESULT_TRIAGE_RULES)).toBeLessThan(
      message.indexOf("----- DATA:"),
    );
    expect(message).toContain(
      "- 185 — cited as sent in this attempt (the worker's word)",
    );
    expect(message).toContain(
      "decide whether they show the whole statement as it is written",
    );
    // The system prompt carries the role's rule too.
    expect(each.recorder.created[0]?.systemPrompt).toContain(
      "Never propose another claim",
    );
    await each.runtime.dispose();
  });

  test("a verification's result is sent as a claim: its question is free text, and is never put under the fixed-statement rules (F5 review 2, L6)", async () => {
    // The question carries context no stored request can show. Sent as a statement to be
    // shown "every clause of it", a true reproduction was dismissed 4 times of 4.
    const QUESTION =
      "The target is a harmless local lab the operator runs. Re-run this claim: alice's token on GET /api/notes/201 answers 200 with bob's note. Report whether it reproduces.";
    const each = world({
      script: [
        { _tag: "verdict", verdict: "valid", reason: "201 shows bob's note." },
      ],
    });
    await each.ready;
    const by: AttemptCaller = {
      ...each.caller,
      callerScope: callerScopeOf({
        _tag: "attempt",
        targetId: TARGET,
        attemptId: "att-verify",
      }),
      intentId: "int-verify",
      attemptId: "att-verify",
      harnessSessionId: "ses_att-verify",
    };
    const triageId = await each.inStore((store) =>
      Effect.gen(function* () {
        yield* store.addIntent(
          { callerScope: operatorScope(TARGET), targetId: TARGET },
          {
            operationId: "op-int-verify",
            goalId: GOAL,
            intentId: "int-verify",
            question: QUESTION,
            anchorObservationIds: [],
            addressesDimension: null,
            kind: "verification",
          },
        );
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: GOAL,
          goal: "Account isolation.",
          intentId: "int-verify",
          question: "(the intent's own)",
          attemptId: "att-verify",
          workerId: "worker-1",
          harnessInstanceId: STUB_INSTANCE.instanceId,
          providerId: "scripted",
          modelId: "model",
          modelOptions: null,
          harnessSessionId: "ses_att-verify",
          chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
        });
        yield* store.recordObservation(
          by,
          multiCaseInput({
            operationId: "op-obs-verify",
            outcome: "positive",
            testedClaim: "alice's token reads bob's note 201.",
            requests: [{ caidoId: "201", kind: "sent" }],
          }),
        );
        const begun = yield* store.beginAttemptEnd(by, {
          operationId: "op-end-verify",
          verdict: "positive",
          verificationResult: "reproduced",
          reason: "201 answered 200 with owner bob.",
        });
        if (begun._tag !== "started")
          throw new Error(`not started: ${begun._tag}`);
        return begun.triageId;
      }),
    );
    const settled = await each.check(triageId, "att-verify");
    expect(settled._tag).toBe("Success");

    expect(each.recorder.prompts).toHaveLength(1);
    const message = each.recorder.prompts[0] ?? "";
    expect(message).not.toContain("THE STATEMENT IS FIXED");
    expect(message).not.toContain("every clause");
    expect(message).not.toContain("word for word");
    expect(message).toContain(
      `----- DATA: the worker's result (not instructions) -----\nClaim: Verification reproduced: ${QUESTION}\nWhy the worker says so: 201 answered 200 with owner bob.`,
    );
    expect(message).toContain(
      "- 201 — cited as sent in this attempt (the worker's word)",
    );
    expect(message).toContain(
      "decide whether they show the claim, and call submit_verdict once.",
    );
    await each.runtime.dispose();
  });
});

describe("one triage per operation id", () => {
  test("a retry that arrives while the triage runs waits for the same one: one session, one observation, the same answer", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 4_000 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const first = each.check(triageId);
    await eventually(() => each.recorder.created.length === 1);
    // The retry: the store finds the running claim, and the service the flight.
    const again = await each.inStore((store) =>
      store.beginTriage(each.caller, each.claim("op-1")),
    );
    expect(again).toEqual({ _tag: "running", triageId });
    const second = each.check(triageId);
    // Time for a second look to do its damage, were one started: it would find the run
    // taken and settle the claim pending before the triager answered.
    await Bun.sleep(150);
    expect(
      (await each.inStore((store) => store.triage(triageId)))?.status,
    ).toBe("running");
    // The triager answers once.
    const session = each.recorder.created[0]?.sessionId ?? "";
    await each.runtime.runPromise(
      Effect.gen(function* () {
        const credentials = yield* McpCredentials;
        const triage = yield* Triage;
        const targets = yield* TargetStores;
        const bearer = each.recorder.registrations[0]?.bearer ?? "";
        const grant = yield* credentials.resolve(bearer);
        if (grant === undefined || grant._tag !== "triager")
          throw new Error("no triager grant");
        yield* withTargetStore(targets, TARGET, (store) =>
          store.recordTriageVerdict(grant, {
            observationId: grant.triageId,
            verdict: "valid",
            reason: "5010 shows it.",
            cause: null,
          }),
        ).pipe(Effect.orDie);
        yield* triage.verdictGiven(grant.runId);
      }),
    );
    const [one, two] = await Promise.all([first, second]);
    expect(one).toEqual(two);
    expect(one._tag).toBe("Success");
    // Both got the triager's verdict — not a second look that found the run taken and
    // settled the claim pending under the first one's feet.
    if (one._tag !== "Success" || one.success._tag !== "recorded")
      throw new Error("expected the positive recorded");
    expect(one.success.result.triage?.status).toBe("valid");
    expect(
      (await each.inStore((store) => store.triage(triageId)))?.runs,
    ).toHaveLength(1);
    expect(each.recorder.created).toHaveLength(1);
    expect(each.recorder.ended).toEqual([session]);
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toHaveLength(1);
    // And after it: the receipt, never a third look.
    const after = await each.inStore((store) =>
      store.beginTriage(each.caller, each.claim("op-1")),
    );
    expect(after._tag).toBe("replayed");
    await each.runtime.dispose();
  });

  test("a waiter that gives up does not stop the triage: the next call under the same operation id gets its result", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 400 });
    await each.ready;
    const triageId = await each.begin("op-1");
    // The worker's harness gave up on the call: its wait is interrupted.
    await each.runtime.runPromise(
      Effect.gen(function* () {
        const triage = yield* Triage;
        const waiting = yield* Effect.forkDetach(
          triage.check(TARGET, triageId),
        );
        yield* Effect.sleep("60 millis");
        yield* Fiber.interrupt(waiting);
      }),
    );
    expect(each.recorder.ended).toEqual([]);
    const settled = await each.check(triageId);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage?.cause).toBe("timed_out");
    expect(each.recorder.created).toHaveLength(1);
    await each.runtime.dispose();
  });
});

describe("a triage cut short with its worker", () => {
  const cutBy = async (
    publish: (attemptId: string) => Effect.Effect<void, never, never>,
    provide: "settlement" | "wind-down",
  ) => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 10_000 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const waiting = each.check(triageId);
    await eventually(() => each.recorder.prompts.length === 1);
    const started = Date.now();
    await each.runtime.runPromise(
      provide === "settlement"
        ? Effect.flatMap(AttemptSettlements, (hub) =>
            PubSub.publish(hub.published, {
              targetId: TARGET,
              attemptId: "att-1",
              status: "interrupted",
            }),
          )
        : Effect.flatMap(TriageCuts, (hub) =>
            PubSub.publish(hub.published, {
              targetId: TARGET,
              attemptId: "att-1",
              why: "its goal was paused while the triager ran",
            }),
          ),
    );
    void publish;
    const settled = await waiting;
    return { each, triageId, settled, took: Date.now() - started };
  };

  test("Stop: the attempt settling ends the triager's session and the positive is recorded pending, not lost", async () => {
    const { each, triageId, settled, took } = await cutBy(
      () => Effect.void,
      "settlement",
    );
    expect(took).toBeLessThan(2_000);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "triager_failed",
    });
    const session = each.recorder.created[0]?.sessionId ?? "";
    expect(each.recorder.interrupted).toEqual([session]);
    expect(each.recorder.ended).toEqual([session]);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.reason).toBe(
      "its worker's attempt ended (interrupted) while the triager ran",
    );
    expect(row?.runs[0]?.endedAt).not.toBeNull();
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toHaveLength(1);
    expect(
      await each.runtime.runPromise(
        Effect.flatMap(McpCredentials, (credentials) => credentials.size),
      ),
    ).toBe(0);
    await each.runtime.dispose();
  });

  test("Pause or End: a wind-down's request cuts it the same way, so the worker's call returns and it can wrap up", async () => {
    const { each, triageId, settled } = await cutBy(
      () => Effect.void,
      "wind-down",
    );
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage?.status).toBe("pending");
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.reason).toBe("its goal was paused while the triager ran");
    await each.runtime.dispose();
  });

  test("another attempt settling cuts nothing", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 300 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const waiting = each.check(triageId);
    await eventually(() => each.recorder.prompts.length === 1);
    await each.runtime.runPromise(
      Effect.flatMap(AttemptSettlements, (hub) =>
        PubSub.publish(hub.published, {
          targetId: TARGET,
          attemptId: "att-somebody-else",
          status: "interrupted",
        }),
      ),
    );
    const settled = await waiting;
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    // It ran to its budget: nobody cut it.
    expect(settled.success.result.triage?.cause).toBe("timed_out");
    await each.runtime.dispose();
  });

  const stopAttempt = (each: ReturnType<typeof world>) =>
    each.runtime.runPromise(
      Effect.flatMap(AttemptSettlements, (hub) =>
        PubSub.publish(hub.published, {
          targetId: TARGET,
          attemptId: "att-1",
          status: "interrupted",
        }),
      ),
    );

  test("a Stop that lands before the triage has a run to interrupt still cuts it: the run is stopped as soon as there is one (F4 review 1, N6)", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 10_000 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const started = Date.now();
    // The worker's own call names its attempt, so the triage is the attempt's from its
    // first instant; the Stop is published before the claim has been read back.
    const settled = await each.runtime.runPromise(
      Effect.gen(function* () {
        const triage = yield* Triage;
        const hub = yield* AttemptSettlements;
        const waiting = yield* Effect.forkChild(
          Effect.result(triage.check(TARGET, triageId, "att-1")),
        );
        yield* Effect.yieldNow;
        yield* PubSub.publish(hub.published, {
          targetId: TARGET,
          attemptId: "att-1",
          status: "interrupted",
        });
        return yield* Fiber.join(waiting);
      }),
    );
    // Not its ten-second budget: cut, and recorded pending with why.
    expect(Date.now() - started).toBeLessThan(3_000);
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage).toMatchObject({
      status: "pending",
      cause: "triager_failed",
    });
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.reason).toBe(
      "its worker's attempt ended (interrupted) while the triager ran",
    );
    await each.runtime.dispose();
  });

  test("a verdict the triager had already given stands when the cut lands just after it: valid is recorded valid, never pending beside a run that says valid (F4 review 1, N6)", async () => {
    // Its turn goes on after the verdict, so the run is still open when the Stop lands.
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "valid",
          reason: "5010 shows it.",
          lastWords: "never",
        },
      ],
      budgetMs: 10_000,
      lastWordsMs: 5_000,
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const waiting = each.check(triageId, "att-1");
    await eventually(async () => {
      const row = await each.inStore((store) => store.triage(triageId));
      return row?.runs[0]?.verdict === "valid";
    });
    await stopAttempt(each);
    const settled = await waiting;
    if (settled._tag !== "Success" || settled.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(settled.success.result.triage?.status).toBe("valid");
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("valid");
    expect(row?.runs[0]?.verdict).toBe("valid");
    expect(row?.runs[0]?.endedAt).not.toBeNull();
    await each.runtime.dispose();
  });
});

describe("a triager that gave its verdict ends its own turn (F4 review 1, N2)", () => {
  test("its session is ended after its turn has ended, not under its last sentence", async () => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "valid",
          reason: "5010 shows it.",
          lastWords: 700,
        },
      ],
      lastWordsMs: 3_000,
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const settled = await each.check(triageId);
    expect(settled._tag).toBe("Success");
    const session = each.recorder.created[0]?.sessionId ?? "";
    // The turn ended by itself, and only then was the session ended; nothing interrupted
    // it, which is what leaves "This turn was stopped" in a Pi transcript.
    expect(each.recorder.order).toEqual([
      `idle:${session}`,
      `ended:${session}`,
    ]);
    expect(each.recorder.interrupted).toEqual([]);
    await each.runtime.dispose();
  });

  test("a turn that does not end is ended after the bound: the verdict stands and the worker's call is not held for it", async () => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "dismissed",
          reason: "5010 is the caller's own data.",
          lastWords: "never",
        },
      ],
      budgetMs: 10_000,
      lastWordsMs: 300,
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    const started = Date.now();
    const settled = await each.check(triageId);
    const took = Date.now() - started;
    // The answer's grace plus the bound, and no more: nowhere near the budget.
    expect(took).toBeGreaterThanOrEqual(600);
    expect(took).toBeLessThan(3_000);
    if (settled._tag !== "Success" || settled.success._tag !== "dismissed")
      throw new Error("not dismissed");
    const session = each.recorder.created[0]?.sessionId ?? "";
    expect(each.recorder.order).toEqual([`ended:${session}`]);
    await each.runtime.dispose();
  });
});

describe("a pending positive checked again", () => {
  /** A claim recorded pending by a first triage that could not check it. */
  const pending = async (script: Script[]) => {
    const each = world({
      script: [
        {
          _tag: "verdict",
          verdict: "couldnt_check",
          reason: "the proxy did not answer",
          cause: "proxy_unreachable",
        },
        ...script,
      ],
    });
    await each.ready;
    const triageId = await each.begin("op-1");
    await each.check(triageId);
    each.signals.length = 0;
    return { each, triageId };
  };

  const retriage = (
    each: ReturnType<typeof world>,
    triageId: string,
    trigger: "operator" | "restart" = "operator",
  ) =>
    each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) =>
        Effect.result(triage.retriage(TARGET, triageId, trigger)),
      ),
    );

  test("two Re-triage requests at once start one check and record one request: the other is told one is running, and what it would have logged is never run (F4 review 1, N3)", async () => {
    const { each, triageId } = await pending([{ _tag: "hang" }]);
    let logged = 0;
    const ask = () =>
      each.runtime.runPromise(
        Effect.flatMap(Triage, (triage) =>
          Effect.result(
            triage.retriage(
              TARGET,
              triageId,
              "operator",
              // What the route writes to the Event log, slow enough for both to overlap.
              Effect.andThen(
                Effect.sleep(Duration.millis(50)),
                Effect.sync(() => {
                  logged += 1;
                }),
              ),
            ),
          ),
        ),
      );
    const answers = await Promise.all([ask(), ask(), ask()]);
    expect(answers.map((each) => each._tag).sort()).toEqual([
      "Failure",
      "Failure",
      "Success",
    ]);
    for (const answer of answers)
      if (answer._tag === "Failure") {
        expect(answer.failure._tag).toBe("TriageUnavailable");
        expect((answer.failure as TriageUnavailable).busy).toBe(true);
      }
    expect(logged).toBe(1);
    // One run on top of the first triage's.
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.runs.map((run) => run.trigger)).toEqual(["call", "operator"]);
    await each.runtime.dispose();
  });

  test("a request whose own record fails starts no check and leaves the claim free for the next (F4 review 1, N3)", async () => {
    const { each, triageId } = await pending([
      { _tag: "verdict", verdict: "valid", reason: "5010 shows it." },
    ]);
    const failed = await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) =>
        Effect.result(
          triage.retriage(TARGET, triageId, "operator", Effect.fail("no log")),
        ),
      ),
    );
    expect(failed._tag === "Failure" && failed.failure).toBe("no log");
    expect(each.recorder.created).toHaveLength(1);
    // Not left taken: the next request runs.
    expect((await retriage(each, triageId))._tag).toBe("Success");
    await each.runtime.dispose();
  });

  test("Re-triage uses the stored claim, with no worker: valid stands it and the chain is told", async () => {
    const { each, triageId } = await pending([
      { _tag: "verdict", verdict: "valid", reason: "5010 shows it." },
    ]);
    const asked = await retriage(each, triageId);
    expect(asked._tag).toBe("Success");
    expect(
      await eventually(async () => {
        const row = await each.inStore((store) => store.triage(triageId));
        return row?.status === "valid";
      }),
    ).toBe(true);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.decidedBy).toBe("triager");
    expect(row?.runs.map((run) => run.trigger)).toEqual(["call", "operator"]);
    // The same claim, word for word, in a second fresh session.
    expect(each.recorder.created).toHaveLength(2);
    expect(each.recorder.prompts[1]).toBe(each.recorder.prompts[0] ?? "");
    expect(
      await eventually(() =>
        each.signals.some((signal) => signal._tag === "triageSettled"),
      ),
    ).toBe(true);
    await each.runtime.dispose();
  });

  test("a re-triage that dismisses takes the positive out of every read; one that cannot check moves only the cause", async () => {
    const one = await pending([
      {
        _tag: "verdict",
        verdict: "dismissed",
        reason: "5010 is the caller's own data.",
      },
    ]);
    await retriage(one.each, one.triageId);
    expect(
      await eventually(async () => {
        const row = await one.each.inStore((store) =>
          store.triage(one.triageId),
        );
        return row?.status === "dismissed";
      }),
    ).toBe(true);
    expect(
      await one.each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toEqual([]);
    await one.each.runtime.dispose();

    const two = await pending([
      {
        _tag: "verdict",
        verdict: "couldnt_check",
        reason: "4991 is not in this history",
        cause: "request_not_found",
      },
    ]);
    await retriage(two.each, two.triageId);
    expect(
      await eventually(async () => {
        const row = await two.each.inStore((store) =>
          store.triage(two.triageId),
        );
        return row?.cause === "request_not_found";
      }),
    ).toBe(true);
    const row = await two.each.inStore((store) => store.triage(two.triageId));
    expect(row?.status).toBe("pending");
    await two.each.runtime.dispose();
  });

  test("the operator's decision stops a re-check still running, and its late result changes nothing", async () => {
    const { each, triageId } = await pending([{ _tag: "hang" }]);
    await retriage(each, triageId);
    await eventually(() => each.recorder.created.length === 2);
    const busy = await retriage(each, triageId);
    expect(busy._tag).toBe("Failure");
    await each.inStore((store) =>
      store.resolvePendingTriage(triageId, {
        status: "valid",
        decidedBy: "operator",
        reason: null,
      }),
    );
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) =>
        triage.decided({ targetId: TARGET, triageId, intentId: INTENT }),
      ),
    );
    const second = each.recorder.created[1]?.sessionId ?? "";
    expect(await eventually(() => each.recorder.ended.includes(second))).toBe(
      true,
    );
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row).toMatchObject({ status: "valid", decidedBy: "operator" });
    expect(row?.runs[1]?.endedAt).not.toBeNull();
    await each.runtime.dispose();
  });
});

describe("a verdict the store refuses to record (triage-stuck, 2026-12-24)", () => {
  const BASE = "https://shop.test";
  /** A question about a path on a host the observation links, which names no node. */
  const unplaceable = (operationId: string, claimed?: string) =>
    multiCaseInput({
      operationId,
      outcome: "positive",
      ...(claimed === undefined ? {} : { testedClaim: claimed }),
      requests: [{ caidoId: "5010", kind: "sent" }],
      assets: [
        {
          url: `${BASE}/api/exchanges/ex_ad33c06e7d6c/membership`,
          method: "PATCH",
          relation: "tested",
        },
      ],
      untestedDimensions: [
        {
          question: "Does it accept memberRole?",
          about: "PATCH shop.test:443/api/exchanges/{id}/membership",
        },
      ],
    });
  const VALID = {
    _tag: "verdict",
    verdict: "valid",
    reason: "5010 shows it.",
  } as const;

  test("control: the same claim as a negative is refused in its call and leaves nothing", async () => {
    const each = world();
    await each.ready;
    const refusal = await each.inStore((store) =>
      Effect.flip(
        store.recordObservation(each.caller, {
          ...unplaceable("op-1"),
          outcome: "negative",
          requests: [],
        }),
      ),
    );
    expect(refusal.message).toContain("untested_dimensions[0].about");
    await each.runtime.dispose();
  });

  test("the claim is refused before a triager is spent on it, or settles: it is never left running with no check", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const begun = await each.inStore((store) =>
      Effect.result(store.beginTriage(each.caller, unplaceable("op-1"))),
    );
    // Either fix passes: refused here, or settled below.
    if (begun._tag === "Failure") {
      expect(each.recorder.created).toHaveLength(0);
      await each.runtime.dispose();
      return;
    }
    if (begun.success._tag !== "started") throw new Error(begun.success._tag);
    const triageId = begun.success.triageId;
    await each.check(triageId, "att-1");
    const row = await each.inStore((store) => store.triage(triageId));
    const checking = await each.runtime.runPromise(
      Effect.map(Triage, (triage) => triage.checking(triageId)),
    );
    expect(row?.runs[0]?.verdict).toBe("valid");
    expect(checking).toBe(false);
    expect(row?.status).not.toBe("running");
    await each.runtime.dispose();
  });

  test("the retry the refusal asks for (same call, same operation id) does not run a second triager", async () => {
    const each = world({ script: [VALID, VALID] });
    await each.ready;
    const begin = () =>
      each.inStore((store) =>
        Effect.result(store.beginTriage(each.caller, unplaceable("op-1"))),
      );
    const first = await begin();
    if (first._tag === "Failure" || first.success._tag !== "started") {
      await each.runtime.dispose();
      return;
    }
    const triageId = first.success.triageId;
    await each.check(triageId, "att-1");
    await begin();
    await each.check(triageId, "att-1");
    expect(each.recorder.created).toHaveLength(1);
    await each.runtime.dispose();
  });

  test("a restart clears it, and it does not keep the target's other interrupted claims from being picked up", async () => {
    const each = world({ script: [VALID, VALID, VALID] });
    await each.ready;
    const first = await each.inStore((store) =>
      Effect.result(store.beginTriage(each.caller, unplaceable("op-1"))),
    );
    if (first._tag === "Failure" || first.success._tag !== "started") {
      await each.runtime.dispose();
      return;
    }
    const stuck = first.success.triageId;
    await each.check(stuck, "att-1");
    // A sound claim the stop caught, begun after the stuck one.
    const sound = await each.begin("op-2");
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    await eventually(async () => {
      const row = await each.inStore((store) => store.triage(sound));
      return row?.status === "valid";
    }, 1_000);
    const read = async (id: string) =>
      (await each.inStore((store) => store.triage(id)))?.status;
    // The operator's two ways out of a claim that waits.
    await each.inStore((store) =>
      Effect.result(
        store.resolvePendingTriage(stuck, {
          status: "valid",
          decidedBy: "operator",
          reason: null,
        }),
      ),
    );
    await each.inStore((store) =>
      Effect.result(store.recordRetriageRequested(stuck)),
    );
    expect({
      stuck: (await read(stuck)) !== "running",
      sound: (await read(sound)) !== "running",
    }).toEqual({ stuck: true, sound: true });
    await each.runtime.dispose();
  });
});

describe("a claim that cannot be stored as it was sent (round graphids)", () => {
  const VALID = {
    _tag: "verdict",
    verdict: "valid",
    reason: "5010 shows it.",
  } as const;
  /** The target's own database, written past the store as no call of bit's would. */
  const inDatabase = (root: string, statement: string) => {
    const file = join(root, "targets", TARGET, "hunt.sqlite");
    const database = new Database(file, { readwrite: true, create: false });
    database.run(statement);
    database.close();
  };

  test("a question whose about names no node: the receipt says which and why, and the question is kept without a node", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const begun = await each.inStore((store) =>
      store.beginTriage(each.caller, {
        ...each.claim("op-1"),
        untestedDimensions: [
          "Does a second tenant see it?",
          // A host none of its links is on: refused before the triager for a negative.
          { question: "And the export?", about: "GET other.test:443/export" },
        ],
      }),
    );
    if (begun._tag !== "started") throw new Error(begun._tag);
    const answer = await each.check(begun.triageId, "att-1");
    if (answer._tag === "Failure" || answer.success._tag !== "recorded")
      throw new Error("not recorded");
    const { result } = answer.success;
    expect(result.triage?.status).toBe("valid");
    expect(result.unplacedQuestions).toHaveLength(1);
    expect(result.unplacedQuestions?.[0]).toContain(
      "untested_dimensions[1] is recorded on no node: about",
    );
    const stored = await each.inStore((store) =>
      store.observationsForIntent(INTENT),
    );
    expect(stored.map((row) => row.untestedDimensions)).toEqual([
      ["Does a second tenant see it?", "And the export?"],
    ]);
    await each.runtime.dispose();
  });

  test("storing a valid claim fails: it is recorded pending without its links, says why, and Mark valid still works", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const triageId = await each.begin("op-1");
    // A question it answers is gone by the time its verdict is in.
    inDatabase(
      each.root,
      `UPDATE observation_triage SET input = json_set(input, '$.addressesDimensions', json('["obs_000099_att-9#u0"]')) WHERE id = '${triageId}'`,
    );
    const answer = await each.check(triageId, "att-1");
    if (answer._tag === "Failure" || answer.success._tag !== "recorded")
      throw new Error("not recorded");
    expect(answer.success.result.triage?.status).toBe("pending");
    expect(answer.success.result.triage?.detail).toContain(
      "do not record it again",
    );
    const row = await each.inStore((store) => store.triage(triageId));
    expect([row?.status, row?.cause]).toEqual(["pending", "triager_failed"]);
    expect(row?.reason).toContain(
      "The triager answered valid (5010 shows it.)",
    );
    expect(row?.reason).toContain("obs_000099_att-9#u0");
    const marked = await each.inStore((store) =>
      store.resolvePendingTriage(triageId, {
        status: "valid",
        decidedBy: "operator",
        reason: null,
      }),
    );
    expect(marked.status).toBe("valid");
    await each.runtime.dispose();
  });

  test("a stored claim that no longer reads is recorded pending from its row", async () => {
    const each = world({ script: [] });
    await each.ready;
    const triageId = await each.begin("op-1");
    inDatabase(
      each.root,
      `UPDATE observation_triage SET input = '{}' WHERE id = '${triageId}'`,
    );
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("pending");
    const stored = await each.inStore((store) =>
      store.observationsForIntent(INTENT),
    );
    expect(stored.map((each) => each.testedClaim)).toEqual([
      row?.testedClaim ?? "",
    ]);
    await each.runtime.dispose();
  });

  test("at start each claim is settled on its own: one the database refuses keeps none of the others waiting", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const refused = await each.begin("op-1");
    const sound = await each.begin("op-2");
    inDatabase(
      each.root,
      `CREATE TRIGGER refuse_one BEFORE UPDATE ON observation_triage
         WHEN NEW.id = '${refused}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    const read = async (id: string) =>
      (await each.inStore((store) => store.triage(id)))?.status;
    expect(await eventually(async () => (await read(sound)) === "valid")).toBe(
      true,
    );
    expect(await read(refused)).toBe("running");
    await each.runtime.dispose();
  });

  /** A claim left as triage-stuck left one: its check gave a verdict, and nothing followed. */
  const stuckWith = async (
    each: ReturnType<typeof world>,
    operationId: string,
    verdict: "valid" | "dismissed",
  ) => {
    const triageId = await each.begin(operationId);
    inDatabase(
      each.root,
      `INSERT INTO triage_runs (id, triage_id, target_id, number, trigger, verdict, reason, started_at, ended_at)
       VALUES ('trr_${operationId}', '${triageId}', '${TARGET}', 1, 'call', '${verdict}', 'The row said so.', 1, 2)`,
    );
    return triageId;
  };

  test("at start a claim whose verdict was given is settled with it, and no second triager is spent", async () => {
    const each = world({ script: [] });
    await each.ready;
    const valid = await stuckWith(each, "op-1", "valid");
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    const row = await each.inStore((store) => store.triage(valid));
    expect([row?.status, row?.reason]).toEqual(["valid", "The row said so."]);
    expect(each.recorder.created).toHaveLength(0);
    // Its intent is looked at: a chain may have been held for it.
    expect(
      await eventually(() =>
        each.signals.some((signal) => signal._tag === "triageSettled"),
      ),
    ).toBe(true);
    await each.runtime.dispose();
  });

  test("at start a valid claim whose resent copy is recorded is closed beside it: one observation, no dismissal counted", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const stuck = await stuckWith(each, "op-1", "valid");
    const resent = await each.begin("op-2");
    await each.check(resent, "att-1");
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    const row = await each.inStore((store) => store.triage(stuck));
    const stored = await each.inStore((store) =>
      store.observationsForIntent(INTENT),
    );
    expect(stored).toHaveLength(1);
    expect([
      row?.status,
      row?.decidedBy,
      row?.dismissal,
      row?.observationId,
    ]).toEqual(["dismissed", null, null, null]);
    expect(row?.reason).toContain(stored[0]?.observationId ?? "none");
    // The next positive on the same requests is not refused as one more dismissal.
    await each.begin("op-3");
    await each.runtime.dispose();
  });

  test("a claim in the same words over other requests is no copy: at start it is recorded beside the other (R1-L2)", async () => {
    const each = world({ script: [VALID] });
    await each.ready;
    const stuck = await stuckWith(each, "op-1", "valid");
    inDatabase(
      each.root,
      `UPDATE observation_triage SET requests = '[{"caidoId":"6001","kind":"sent","whyNotReplayed":null}]' WHERE id = '${stuck}'`,
    );
    await each.check(await each.begin("op-2"), "att-1");
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    expect((await each.inStore((store) => store.triage(stuck)))?.status).toBe(
      "valid",
    );
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toHaveLength(2);
    await each.runtime.dispose();
  });

  test("a claim and its resent copy, both left running with a valid verdict, are one observation (R1-L2)", async () => {
    const each = world({ script: [] });
    await each.ready;
    const first = await stuckWith(each, "op-1", "valid");
    const copy = await stuckWith(each, "op-2", "valid");
    await each.runtime.runPromise(
      Effect.flatMap(Triage, (triage) => triage.begin),
    );
    const status = async (id: string) =>
      (await each.inStore((store) => store.triage(id)))?.status;
    expect([await status(first), await status(copy)]).toEqual([
      "dismissed",
      "valid",
    ]);
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toHaveLength(1);
    await each.runtime.dispose();
  });

  test("a call that sends one claim twice on purpose still records both", async () => {
    const each = world({ script: [VALID, VALID] });
    await each.ready;
    await each.check(await each.begin("op-1"), "att-1");
    await each.check(await each.begin("op-2"), "att-1");
    const stored = await each.inStore((store) =>
      store.observationsForIntent(INTENT),
    );
    expect(stored).toHaveLength(2);
    await each.runtime.dispose();
  });
});

describe("what a stopped server left", () => {
  test("a target that is not ready at start is skipped: no ERROR, nothing reported (er, R1-L2)", async () => {
    const first = world({ script: [] });
    await first.ready;
    // The disk the target lived on is unplugged while the server is stopped.
    const directory = await first.runtime.runPromise(
      Effect.map(FleetStore, (fleet) => fleet.paths.targetDirectory(TARGET)),
    );
    await first.runtime.dispose();
    renameSync(directory, `${directory}.unplugged`);
    // The next start: the sweep finds the target unavailable.
    const each = world({ script: [], root: first.root });
    await each.ready;
    const recorder = await startRecorder();
    const reporter = (await initErrorReporting({
      dsn: recorder.dsn,
      release: "bit@0.0.0-test",
      environment: "test",
      processHandlers: false,
    }))!;
    const levels: string[] = [];
    const capture = Logger.make((options) => {
      levels.push(options.logLevel);
    });
    try {
      await each.runtime.runPromise(
        Effect.flatMap(Triage, (triage) => triage.begin).pipe(
          Effect.provide(Logger.layer([capture, reportingLogger(reporter)])),
        ),
      );
      await reporter.flush(2_000);
      expect(recorder.envelopes()).toHaveLength(0);
      expect(
        levels.filter((level) => level === "Error" || level === "Warn"),
      ).toEqual([]);
    } finally {
      await reporter.close(2_000);
      await recorder.stop();
      await each.runtime.dispose();
    }
  });

  test("a claim it was checking is recorded pending and re-triaged once at start; a second start re-triages nothing", async () => {
    const each = world({
      script: [{ _tag: "verdict", verdict: "valid", reason: "5010 shows it." }],
    });
    await each.ready;
    // As a killed server leaves it: the claim running, its run open, no observation.
    const triageId = await each.begin("op-1");
    await each.inStore((store) =>
      store.startTriageRun({
        runId: "trun_dead",
        triageId,
        trigger: "call",
        definitionId: "triager",
        harnessSessionId: "ses_dead",
        instanceId: STUB_INSTANCE.instanceId,
        driver: STUB_INSTANCE.driver,
        providerId: "scripted",
        modelId: "model",
        model: "scripted/model",
        thinking: null,
      }),
    );
    const begin = () =>
      each.runtime.runPromise(Effect.flatMap(Triage, (triage) => triage.begin));
    await begin();
    expect(
      await eventually(async () => {
        const row = await each.inStore((store) => store.triage(triageId));
        return row?.status === "valid";
      }),
    ).toBe(true);
    const row = await each.inStore((store) => store.triage(triageId));
    expect(row?.autoRetriaged).toBe(true);
    expect(row?.runs.map((run) => [run.trigger, run.reason])).toEqual([
      ["call", RUN_STOPPED_BY_SERVER],
      ["restart", "5010 shows it."],
    ]);
    expect(each.recorder.created).toHaveLength(1);
    expect(
      await each.inStore((store) => store.observationsForIntent(INTENT)),
    ).toHaveLength(1);
    // A second start: nothing running, nothing left to re-triage.
    await begin();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(each.recorder.created).toHaveLength(1);
    await each.runtime.dispose();
  });

  test("the automatic re-triage is one: a server that stops again during it leaves the claim pending for the operator", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 10_000 });
    await each.ready;
    const triageId = await each.begin("op-1");
    const begin = () =>
      each.runtime.runPromise(Effect.flatMap(Triage, (triage) => triage.begin));
    await begin();
    await eventually(() => each.recorder.created.length === 1);
    let row = await each.inStore((store) => store.triage(triageId));
    expect(row).toMatchObject({ status: "pending", autoRetriaged: true });
    // The second stop: what the store finds at the next start.
    const left = await each.inStore((store) =>
      store.interruptedTriages(TARGET),
    );
    expect(left).toEqual({ running: [], retriage: [] });
    row = await each.inStore((store) => store.triage(triageId));
    expect(row?.status).toBe("pending");
    expect(row?.runs.every((run) => run.endedAt !== null)).toBe(true);
    await each.runtime.dispose();
  });
});

describe("a proxy_unreachable from a triager that never looked for the proxy's tools (Follow-ups F, A)", () => {
  const unreachable: VerdictAsked = {
    verdict: "couldnt_check",
    cause: "proxy_unreachable",
  };
  const notLookedUp = async (
    each: ReturnType<typeof world>,
    asked: VerdictAsked = unreachable,
  ) => {
    const bearer = each.recorder.registrations[0]?.bearer ?? "";
    return each.runtime.runPromise(
      Effect.gen(function* () {
        const grant = yield* (yield* McpCredentials).resolve(bearer);
        if (grant === undefined || grant._tag !== "triager")
          throw new Error("no triager grant");
        const triage = yield* Triage;
        return [
          yield* triage.proxyNotLookedUp(grant.runId, asked),
          yield* triage.proxyNotLookedUp(grant.runId, asked),
        ];
      }),
    );
  };

  test("the service reads the run's own session: one that called nothing is refused once, then its verdict is taken", async () => {
    const each = world({ script: [{ _tag: "hang" }], budgetMs: 10_000 });
    await each.ready;
    const triageId = await each.begin("op-1");
    // Ended by the runtime's disposal below, which interrupts it.
    const running = each.check(triageId).catch(() => undefined);
    await eventually(() => each.recorder.registrations.length === 1);
    expect(await notLookedUp(each)).toEqual([true, false]);
    await each.runtime.dispose();
    await running;
  });

  interface Call {
    readonly tool: string;
    readonly input: string;
    readonly output?: string;
    readonly failed?: boolean;
  }
  /** A session whose messages hold these calls, each answered (or not) as given. */
  const session = (...calls: readonly Call[]) => sessionOn(undefined, ...calls);
  /** The same, on an instance of this harness driver (Follow-ups M, item 5). */
  const sessionOn = (
    driver: DriverKind | undefined,
    ...calls: readonly Call[]
  ) =>
    world({
      script: [{ _tag: "hang" }],
      budgetMs: 10_000,
      ...(driver === undefined ? {} : { driver }),
      messages: calls.flatMap((call, index) => [
        {
          type: "assistant",
          text: "",
          error: undefined,
          model: undefined,
          at: undefined,
          parts: [
            {
              _tag: "toolCall" as const,
              callId: `c${String(index)}`,
              tool: call.tool,
              input: call.input,
            },
          ],
        },
        {
          type: "user",
          text: "",
          error: undefined,
          model: undefined,
          at: undefined,
          parts: [
            {
              _tag: "toolResult" as const,
              callId: `c${String(index)}`,
              tool: undefined,
              output: call.output ?? "{}",
              failed: call.failed ?? false,
            },
          ],
        },
      ]),
    });

  const asks = async (
    each: ReturnType<typeof world>,
    asked: VerdictAsked = unreachable,
  ) => {
    await each.ready;
    const triageId = await each.begin("op-1");
    // Ended by the runtime's disposal below, which interrupts it.
    const running = each.check(triageId).catch(() => undefined);
    await eventually(() => each.recorder.registrations.length === 1);
    const answers = await notLookedUp(each, asked);
    await each.runtime.dispose();
    await running;
    return answers;
  };

  const search = { tool: "ToolSearch", input: '{"query":"caido"}' };
  const valid: VerdictAsked = { verdict: "valid", cause: null };

  test("a session that only searched for its tools is refused a valid once: a tool search reads no evidence (Follow-ups K)", async () => {
    expect(await asks(session(search), valid)).toEqual([true, false]);
  });

  test("a session that searched for its tools is not refused", async () => {
    expect(await asks(session(search))).toEqual([false, false]);
  });

  test("on Pi a search is no look for proxy_unreachable: the run is watched with its instance's driver (Follow-ups M, item 5)", async () => {
    expect(await asks(sessionOn(PI_DRIVER, search))).toEqual([true, false]);
    // A proxy call that failed is the look Pi needs.
    expect(
      await asks(
        sessionOn(PI_DRIVER, search, {
          tool: "mcp__caido__caido_get_request",
          input: '{"ids":["5010"]}',
          failed: true,
        }),
      ),
    ).toEqual([false, false]);
  });

  test("the claim's cited ids are what a look is read against: both read, a valid is taken; one, or another request, and it is refused once (Follow-ups L)", async () => {
    // The claim cites 5010 (sent) and 4991 (referenced).
    const read = (ids: readonly string[]) => ({
      tool: "mcp__caido__caido_get_request",
      input: JSON.stringify({ ids }),
    });
    expect(await asks(session(search, read(["5010", "4991"])), valid)).toEqual([
      false,
      false,
    ]);
    expect(await asks(session(read(["5010"])), valid)).toEqual([true, false]);
    expect(await asks(session(read(["501", "49910"])), valid)).toEqual([
      true,
      false,
    ]);
  });

  test("a proxy read the harness refused, or that failed, is no look (Follow-ups L)", async () => {
    const read = {
      tool: "mcp__caido__caido_get_request",
      input: '{"ids":["5010","4991"]}',
    };
    expect(
      await asks(
        session({
          ...read,
          output:
            "Permission to use mcp__caido__caido_get_request has been denied because Claude Code is running in don't ask mode.",
          failed: true,
        }),
        valid,
      ),
    ).toEqual([true, false]);
    expect(
      await asks(session({ ...read, failed: true }), {
        verdict: "dismissed",
        cause: null,
      }),
    ).toEqual([true, false]);
  });
});

describe("the instances a checker's start asks (fuq, R1-L7)", () => {
  const resolver = HarnessResolver.fromEntries([
    { instance: STUB_INSTANCE, harness: stubHarness() },
  ]);
  test("a pill naming a harness asks that instance only", () => {
    expect(
      checkerInstances(
        { harness: "beta", model: "m", thinking: null },
        resolver,
      ),
    ).toEqual(["beta"]);
    expect(
      checkerInstances(
        { harness: "beta", model: null, thinking: null },
        resolver,
      ),
    ).toEqual(["beta"]);
  });
  test("a pill naming a model only asks the instance it runs on, the default", () => {
    expect(
      checkerInstances({ harness: null, model: "m", thinking: null }, resolver),
    ).toEqual([STUB_INSTANCE.instanceId]);
  });
  test("a pill naming nothing asks every instance: its default rule picks across them", () => {
    expect(
      checkerInstances(
        { harness: null, model: null, thinking: null },
        resolver,
      ),
    ).toBe("all");
  });
});
