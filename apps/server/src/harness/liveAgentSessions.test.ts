/**
 * The shared session spine, driven with the scope importer's descriptor.
 *
 * `plan/goalConversation.test.ts` already drives the spine through the goal surface, and is
 * the safety net that says the extraction changed nothing there. This file is about what
 * the importer adds to it and what no route can yet reach: there is no "second message to
 * an import" until S3, so the concurrency property is asserted here, against the registry
 * the importer is built on, with an importer credential and the importer endpoint — the
 * same descriptor `import/scopeImporter.ts` passes.
 *
 * Real: the fleet layout and its role-directory check, the credential registry. Faked: the
 * harness, because what is under test is the seam around it.
 */
import type { SessionPermissions } from "@bit/prompts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Scope } from "effect";
import { TestClock } from "effect/testing";

import {
  SESSION_NOT_FOUND_TAG,
  type AgentHarness,
  type McpRegistration,
  type SessionRef,
  type TerminalOutcome,
} from "./agentHarness";
import { HarnessTransportError } from "./errors";
import {
  makeLiveAgentSessions,
  SHUTDOWN_CLOSE_CONCURRENCY,
  type LiveAgentSessions,
  type OpenPlan,
} from "./liveAgentSessions";
import { recordModelSwitches, recordPrompts, stubHarness } from "./stubHarness";
import { turnStopped } from "./turnStop";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { BitSkills } from "../skills/skillStore";
import type { WorkerUrls } from "../run/supervisor";

const TARGET = "acme-corp";
const IMPORT = "imp_concurrent";

const URLS: WorkerUrls = {
  mcp: "http://127.0.0.1:9/api/v1/mcp",
  plannerMcp: "http://127.0.0.1:9/api/v1/planner/mcp",
  fallbackMcp: "http://127.0.0.1:9/api/v1/fallback/mcp",
  evaluatorMcp: "http://127.0.0.1:9/api/v1/evaluator/mcp",
  workerEvaluatorMcp: "http://127.0.0.1:9/api/v1/worker-evaluator/mcp",
  challengerMcp: "http://127.0.0.1:9/api/v1/challenger/mcp",
  butlerMcp: "http://127.0.0.1:9/api/v1/butler/mcp",
  triagerMcp: "http://127.0.0.1:9/api/v1/triager/mcp",
  reviewerMcp: "http://127.0.0.1:9/api/v1/reviewer/mcp",
  goalMcp: "http://127.0.0.1:9/api/v1/goal/mcp",
  importerMcp: "http://127.0.0.1:9/api/v1/importer/mcp",
};

const scratches: string[] = [];
afterEach(() => {
  for (const scratch of scratches.splice(0)) {
    rmSync(scratch, { recursive: true, force: true });
  }
});

interface Recorder {
  readonly created: {
    sessionId: string;
    multiTurn: boolean;
    permissions?: SessionPermissions | undefined;
    /** The names of the skills it was handed, when it was handed any. */
    skills?: readonly string[];
  }[];
  readonly registrations: { name: string; url: string; bearer: string }[];
  readonly unregistrations: string[];
  readonly prompts: { sessionId: string; delivery: string }[];
  /** Sessions ended (`AgentHarness.endSession`), in order. */
  readonly ended: string[];
  /** `end:<id>` and `unregister:<id>`, interleaved as they happened. */
  readonly trail: string[];
}

/**
 * A harness with three places an opener can be parked: inside `createSession`; inside
 * `registerMcpServer`, with a credential minted and nothing yet published; and inside the
 * opening prompt, after the entry is published and before it is preambled. Every other step
 * is `Effect.sync`, so without a suspension point two openers would never interleave and
 * the permit would be tested by nothing. A fourth, inside `unregisterMcpServer`, parks a
 * *close* halfway through its scope.
 */
const gatedHarness = (
  recorder: Recorder,
  gates: {
    readonly createEntered?: Deferred.Deferred<void>;
    readonly createGate?: Deferred.Deferred<void>;
    readonly registerEntered?: Deferred.Deferred<void>;
    readonly registerGate?: Deferred.Deferred<void>;
    readonly promptEntered?: Deferred.Deferred<void>;
    readonly promptGate?: Deferred.Deferred<void>;
    readonly unregisterEntered?: Deferred.Deferred<void>;
    readonly unregisterGate?: Deferred.Deferred<void>;
  },
): AgentHarness["Service"] => {
  let minted = 0;
  return stubHarness({
    newSessionId: () => {
      minted += 1;
      return `ses_${String(minted)}`;
    },
    createSession: (input) =>
      Effect.gen(function* () {
        if (gates.createEntered !== undefined) {
          yield* Deferred.succeed(gates.createEntered, undefined);
        }
        if (gates.createGate !== undefined) {
          yield* Deferred.await(gates.createGate);
        }
        const id = input.sessionId ?? "ses_unchosen";
        recorder.created.push({
          sessionId: id,
          multiTurn: input.multiTurn === true,
          permissions: input.permissions,
          ...(input.skills === undefined
            ? {}
            : { skills: input.skills.map((skill) => skill.name) }),
        });
        return { id };
      }),
    registerMcpServer: (_sessionId, name, config: McpRegistration) =>
      Effect.gen(function* () {
        if (gates.registerEntered !== undefined) {
          yield* Deferred.succeed(gates.registerEntered, undefined);
        }
        if (gates.registerGate !== undefined) {
          yield* Deferred.await(gates.registerGate);
        }
        recorder.registrations.push({
          name,
          url: config.url,
          bearer: Redacted.value(
            config.headers["authorization"] ?? Redacted.make(""),
          ),
        });
      }),
    unregisterMcpServer: (sessionId) =>
      Effect.gen(function* () {
        if (gates.unregisterEntered !== undefined) {
          yield* Deferred.succeed(gates.unregisterEntered, undefined);
        }
        if (gates.unregisterGate !== undefined) {
          yield* Deferred.await(gates.unregisterGate);
        }
        recorder.unregistrations.push(sessionId);
        recorder.trail.push(`unregister:${sessionId}`);
      }),
    endSession: ({ id: sessionId }) =>
      Effect.sync(() => {
        recorder.ended.push(sessionId);
        recorder.trail.push(`end:${sessionId}`);
      }),
    prompt: (sessionId, _text, delivery = { _tag: "open" as const }) =>
      Effect.gen(function* () {
        if (delivery._tag === "open") {
          if (gates.promptEntered !== undefined) {
            yield* Deferred.succeed(gates.promptEntered, undefined);
          }
          if (gates.promptGate !== undefined) {
            yield* Deferred.await(gates.promptGate);
          }
        }
        recorder.prompts.push({ sessionId, delivery: delivery._tag });
        return { delivered: true };
      }),
  });
};

/**
 * The durable turn marks as a set in memory, with every write in order: what
 * `conversation/turnMarks.ts` does to the target's store, without the store.
 */
interface TurnMarksRecorder {
  readonly marked: { readonly has: (sessionId: string) => boolean };
  readonly trail: string[];
  readonly role: {
    readonly open: (entry: {
      readonly sessionId: string;
    }) => Effect.Effect<number | undefined>;
    readonly settled: (
      entry: { readonly sessionId: string },
      mark?: number,
    ) => Effect.Effect<void>;
  };
}

/**
 * Each mark gets an identity as the store's `opened_at` does, and a settle that names one
 * takes away only that one. `beforeSettle` runs between a settle being asked for and its
 * delete, where a store's open and statement are.
 */
const turnMarksRecorder = (
  beforeSettle: Effect.Effect<void> = Effect.void,
): TurnMarksRecorder => {
  const marks = new Map<string, number>();
  const marked = { has: (sessionId: string) => marks.has(sessionId) };
  const trail: string[] = [];
  let next = 0;
  return {
    marked,
    trail,
    role: {
      open: (entry) =>
        Effect.sync(() => {
          next += 1;
          marks.set(entry.sessionId, next);
          trail.push(`open:${entry.sessionId}`);
          return next;
        }),
      settled: (entry, mark) =>
        Effect.andThen(
          beforeSettle,
          Effect.sync(() => {
            if (mark === undefined || marks.get(entry.sessionId) === mark)
              marks.delete(entry.sessionId);
            trail.push(`settled:${entry.sessionId}`);
          }),
        ),
    },
  };
};

/**
 * Runs `body` with an importer-shaped registry in a scope that is closed afterwards, and
 * hands back the credential registry so a test can count grants after the close.
 */
const withImporterSessions = async <A>(
  harness: AgentHarness["Service"],
  body: (input: {
    readonly sessions: LiveAgentSessions<undefined>;
    readonly plan: OpenPlan<undefined>;
    readonly credentials: McpCredentials["Service"];
  }) => Effect.Effect<A, unknown, Scope.Scope>,
  options?: {
    /** The surface's durable turn marks (`LiveSessionRole.turns`), as a test records them. */
    readonly turns?: TurnMarksRecorder;
    /** bit's skills as the process provides them; absent, none are provided. */
    readonly skills?: BitSkills["Service"];
    /** Closes an idle session (`LiveSessionRole.idle`), on the test's own clock. */
    readonly idle?: {
      readonly afterMs: number;
      readonly holds?: () => boolean;
    };
  },
) => {
  const scratch = mkdtempSync(join(tmpdir(), "bit-live-sessions-"));
  scratches.push(scratch);
  const workspace = join(scratch, "work");
  mkdirSync(workspace, { recursive: true });

  return Effect.runPromise(
    Effect.gen(function* () {
      const fleet = yield* FleetStore;
      const credentials = yield* McpCredentials;
      yield* fleet.register({
        targetId: TARGET,
        name: "Acme Corp",
        scopeNote: "",
        workspacePath: workspace,
      });
      const ended: string[] = [];
      const reasons: string[] = [];
      /** Who `idle.closed` ran for, and how many it had when each session's close ended. */
      const told: string[] = [];
      const toldAtClose: number[] = [];
      // The layer's scope, closed by hand so the finalizer is observable.
      const layerScope = yield* Scope.make();
      const sessions = yield* makeLiveAgentSessions<undefined>(
        { endpoints: { urls: Effect.succeed(URLS) } },
        {
          endpoint: (urls) => urls.importerMcp,
          permissions: { "claude-code": "preapproved", pi: "full" },
          role: "importer",
          issue: (input) =>
            credentials.issueWithoutExpiry({
              _tag: "importer",
              targetId: input.targetId,
              importId: input.id,
            }),
          revokeStray: credentials.revokeImport,
          ...(options?.turns === undefined
            ? {}
            : { turns: options.turns.role }),
          afterClose: (entry, reason) =>
            Effect.sync(() => {
              ended.push(entry.id);
              reasons.push(reason);
              toldAtClose.push(told.length);
            }),
          ...(options?.idle === undefined
            ? {}
            : {
                idle: {
                  afterMs: options.idle.afterMs,
                  holds: () =>
                    Effect.sync(() => options.idle?.holds?.() ?? false),
                  closed: (entry) =>
                    Effect.sync(() => {
                      told.push(entry.id);
                    }),
                },
              }),
          words: {
            unregisterRefused: "unregister refused",
            strayCredential: "stray importer credential",
            closed: "closed",
            idKey: "importId",
          },
        },
      ).pipe(Scope.provide(layerScope));
      const plan: OpenPlan<undefined> = {
        targetId: TARGET,
        harness,
        model: "stub/model",
        sessionId: harness.newSessionId(),
        title: "bit scope importer: Acme Corp",
        ensureDirectory: fleet.ensureImportDirectory(TARGET, IMPORT),
        workspace,
        openingPrompt: () => "read these pages",
        meta: undefined,
      };
      const result = yield* body({ sessions, plan, credentials });
      yield* Scope.close(layerScope, Exit.void);
      return {
        result,
        ended,
        reasons,
        told,
        toldAtClose,
        afterRelease: yield* credentials.size,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          FleetStore.layer(fleetRootsAt(join(scratch, "fleet"))),
          McpCredentials.layer,
          options?.skills === undefined
            ? Layer.empty
            : Layer.succeed(BitSkills, options.skills),
          options?.idle === undefined ? Layer.empty : TestClock.layer(),
        ),
      ),
    ),
  );
};

const opening = (
  sessions: LiveAgentSessions<undefined>,
  plan: OpenPlan<undefined>,
) =>
  sessions.open<"opened" | "joined", unknown, never>({
    id: IMPORT,
    joined: () => Effect.succeed("joined" as const),
    refuse: (failure) => failure,
    prepare: Effect.succeed(plan),
    opened: () => Effect.succeed("opened" as const),
  });

describe("opening an import session", () => {
  test("two concurrent opens on one import make one session, one credential, one registration", async () => {
    const recorder: Recorder = {
      created: [],
      registrations: [],
      unregistrations: [],
      prompts: [],
      ended: [],
      trail: [],
    };
    const createEntered = Effect.runSync(Deferred.make<void>());
    const createGate = Effect.runSync(Deferred.make<void>());
    const harness = gatedHarness(recorder, { createEntered, createGate });

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          // The first opener parks inside `createSession`, holding the permit; the second
          // is started while it is parked, so the two genuinely interleave.
          const first = yield* Effect.forkChild(opening(sessions, plan));
          yield* Deferred.await(createEntered);
          const second = yield* Effect.forkChild(opening(sessions, plan));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(createGate, undefined);
          return {
            answers: [yield* Fiber.join(first), yield* Fiber.join(second)],
            grants: yield* credentials.size,
            live: sessions.get(IMPORT),
          };
        }),
    );

    expect(outcome.result.answers).toEqual(["opened", "joined"]);
    // The surface's permissions reach the harness as they are (slice 6b).
    expect(recorder.created).toEqual([
      {
        sessionId: "ses_1",
        multiTurn: true,
        permissions: { "claude-code": "preapproved", pi: "full" },
      },
    ]);
    expect(recorder.registrations).toHaveLength(1);
    expect(recorder.registrations[0]?.url).toBe(URLS.importerMcp);
    expect(outcome.result.grants).toBe(1);
    expect(outcome.result.live?.preambled).toBe(true);
    // One opening prompt. The joiner's caller decides what to send; the spine sent nothing.
    expect(recorder.prompts).toEqual([
      { sessionId: "ses_1", delivery: "open" },
    ]);
    // And the finalizer leaves nothing behind.
    expect(outcome.afterRelease).toBe(0);
    expect(recorder.unregistrations).toEqual(["ses_1"]);
    expect(outcome.ended).toEqual([IMPORT]);
    // The layer finalizer's close is a shutdown, not the operator ending it.
    expect(outcome.reasons).toEqual(["shutdown"]);
  });

  test("a session is handed the skills of the surface's role (thin briefing 9)", async () => {
    const recorder: Recorder = {
      created: [],
      registrations: [],
      unregistrations: [],
      prompts: [],
      ended: [],
      trail: [],
    };
    const asked: string[] = [];
    const skills = BitSkills.of({
      ensure: Effect.succeed([]),
      forRole: (role) =>
        Effect.sync(() => {
          asked.push(role);
          return [
            {
              name: `for-${role}`,
              pluginDir: `/skills/for-${role}`,
              skillDir: `/skills/for-${role}/skills/for-${role}`,
            },
          ];
        }),
    });
    await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan }) => opening(sessions, plan),
      { skills },
    );
    expect(asked).toEqual(["importer"]);
    expect(recorder.created).toEqual([
      {
        sessionId: "ses_1",
        multiTurn: true,
        permissions: { "claude-code": "preapproved", pi: "full" },
        skills: ["for-importer"],
      },
    ]);
  });

  test("an opener interrupted before publish leaves no scope behind", async () => {
    const recorder: Recorder = {
      created: [],
      registrations: [],
      unregistrations: [],
      prompts: [],
      ended: [],
      trail: [],
    };
    const registerEntered = Effect.runSync(Deferred.make<void>());
    const registerGate = Effect.runSync(Deferred.make<void>());
    const harness = gatedHarness(recorder, { registerEntered, registerGate });

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          const opener = yield* Effect.forkChild(opening(sessions, plan));
          yield* Deferred.await(registerEntered);
          // A credential is minted into a scope that is in no map yet: the window in which
          // an interrupt used to leave a grant only process death could end.
          const during = yield* credentials.size;
          // A registration is an `acquireRelease` acquire, which is uninterruptible, so the
          // interrupt lands as soon as it completes — still before anything is published.
          // `interruptUnsafe` sends the signal now rather than from a fiber that might
          // start after the gate opens, which would let the opener finish uninterrupted.
          yield* Effect.sync(() => opener.interruptUnsafe());
          yield* Deferred.succeed(registerGate, undefined);
          yield* Fiber.await(opener);
          const after = yield* credentials.size;
          // The permit was released, so a later open is not wedged behind the dead one.
          return {
            during,
            after,
            live: sessions.get(IMPORT),
            reopened: yield* opening(sessions, plan),
          };
        }),
    );

    expect(outcome.result.during).toBe(1);
    expect(outcome.result.after).toBe(0);
    expect(outcome.result.live).toBeUndefined();
    expect(outcome.result.reopened).toBe("opened");
  });

  test("an opener interrupted after publish closes the unpreambled session rather than leave it joinable", async () => {
    const recorder: Recorder = {
      created: [],
      registrations: [],
      unregistrations: [],
      prompts: [],
      ended: [],
      trail: [],
    };
    const promptEntered = Effect.runSync(Deferred.make<void>());
    const promptGate = Effect.runSync(Deferred.make<void>());
    const harness = gatedHarness(recorder, { promptEntered, promptGate });

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          const opener = yield* Effect.forkChild(opening(sessions, plan));
          yield* Deferred.await(promptEntered);
          // Published, registered, holding a grant, and not yet told what it is.
          const during = {
            grants: yield* credentials.size,
            ready: sessions.ready(IMPORT),
            published: sessions.get(IMPORT)?.preambled,
          };
          yield* Fiber.interrupt(opener);
          return {
            during,
            grants: yield* credentials.size,
            live: sessions.get(IMPORT),
          };
        }),
    );

    expect(outcome.result.during).toEqual({
      grants: 1,
      ready: undefined,
      published: false,
    });
    expect(outcome.result.grants).toBe(0);
    expect(outcome.result.live).toBeUndefined();
    expect(recorder.unregistrations).toEqual(["ses_1"]);
    expect(outcome.ended).toEqual([IMPORT]);
    expect(outcome.reasons).toEqual(["open_failed"]);
  });
});

const freshRecorder = (): Recorder => ({
  created: [],
  registrations: [],
  unregistrations: [],
  prompts: [],
  ended: [],
  trail: [],
});

describe("closing an import session that is no longer the id's", () => {
  test("a stale close leaves the newer session under the same id alone", async () => {
    // The goal path's sequence, which S3's `deliverInto` makes reachable here too: two
    // messages delivered into one session whose prompts both fail. The first failure closes
    // it, a third message opens a fresh session under the same id, and only then does the
    // second failure close the session it was holding.
    const recorder = freshRecorder();
    const harness = gatedHarness(recorder, {});

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const first = sessions.get(IMPORT);
          if (first === undefined) return yield* Effect.die("no first session");
          yield* sessions.closeSession(first, "refused");
          yield* opening(sessions, { ...plan, sessionId: "ses_second" });
          // The stale close, holding the first entry.
          yield* sessions.closeSession(first, "refused");
          return {
            live: sessions.get(IMPORT)?.sessionId,
            grants: yield* credentials.size,
            unregistered: [...recorder.unregistrations],
          };
        }),
    );

    // The second session is still the id's, still holds its credential, and its
    // registration was not touched.
    expect(outcome.result.live).toBe("ses_second");
    expect(outcome.result.grants).toBe(1);
    expect(outcome.result.unregistered).toEqual(["ses_1"]);
    // The first session ended once, by its close, and not again by the stale one; the second
    // only by the finalizer.
    expect(recorder.ended).toEqual(["ses_1", "ses_second"]);
    // One end for the first close and one for the finalizer's: the stale close records none.
    expect(outcome.ended).toEqual([IMPORT, IMPORT]);
    // The first close's reason and the finalizer's; nothing for the stale close.
    expect(outcome.reasons).toEqual(["refused", "shutdown"]);
    expect(outcome.afterRelease).toBe(0);
  });

  test("a close still taking its scope down does not revoke the credential of a session opened meanwhile", async () => {
    const recorder = freshRecorder();
    const unregisterEntered = Effect.runSync(Deferred.make<void>());
    const unregisterGate = Effect.runSync(Deferred.make<void>());
    const harness = gatedHarness(recorder, {
      unregisterEntered,
      unregisterGate,
    });

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const first = sessions.get(IMPORT);
          if (first === undefined) return yield* Effect.die("no first session");
          // The close deletes the entry, then parks in the unregister round trip...
          const closing = yield* Effect.forkChild(
            sessions.closeSession(first, "refused"),
          );
          yield* Deferred.await(unregisterEntered);
          // ...and a message that arrives now finds nothing live and opens a new one.
          const reopened = yield* opening(sessions, {
            ...plan,
            sessionId: "ses_second",
          });
          yield* Deferred.succeed(unregisterGate, undefined);
          yield* Fiber.join(closing);
          return {
            reopened,
            live: sessions.get(IMPORT)?.sessionId,
            grants: yield* credentials.size,
          };
        }),
    );

    expect(outcome.result.reopened).toBe("opened");
    expect(outcome.result.live).toBe("ses_second");
    // The first credential went with its scope; the second's is untouched.
    expect(outcome.result.grants).toBe(1);
    expect(outcome.afterRelease).toBe(0);
  });
});

describe("an opener that dies", () => {
  test("a defect before publish leaves no scope and no credential behind", async () => {
    const recorder = freshRecorder();
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, {}),
      // After the credential is minted into a scope that is in no map.
      registerMcpServer: () =>
        Effect.die("the harness threw while registering"),
    };

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(opening(sessions, plan));
          return {
            died: Exit.hasDies(exit),
            grants: yield* credentials.size,
            live: sessions.get(IMPORT),
          };
        }),
    );

    expect(outcome.result.died).toBe(true);
    expect(outcome.result.grants).toBe(0);
    expect(outcome.result.live).toBeUndefined();
  });

  test("a defect after publish closes the unpreambled session, so the next opener builds rather than joins", async () => {
    const recorder = freshRecorder();
    const base = gatedHarness(recorder, {});
    let dies = true;
    const harness: AgentHarness["Service"] = {
      ...base,
      // The opening prompt throws once: published, registered, never told what it is.
      prompt: (sessionId, text, delivery) =>
        dies
          ? Effect.suspend(() => {
              dies = false;
              return Effect.die("the harness threw while prompting");
            })
          : base.prompt(sessionId, text, delivery),
    };

    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(opening(sessions, plan));
          const after = {
            grants: yield* credentials.size,
            live: sessions.get(IMPORT),
          };
          // The permit is released. Without the close, this would find the unpreambled
          // entry inside the permit, skip the `preambled` test, and join it.
          const next = yield* opening(sessions, {
            ...plan,
            sessionId: "ses_second",
          });
          return {
            died: Exit.hasDies(exit),
            after,
            next,
            live: sessions.get(IMPORT),
          };
        }),
    );

    expect(outcome.result.died).toBe(true);
    expect(outcome.result.after).toEqual({ grants: 0, live: undefined });
    expect(outcome.result.next).toBe("opened");
    expect(outcome.result.live?.sessionId).toBe("ses_second");
    expect(outcome.result.live?.preambled).toBe(true);
    expect(recorder.unregistrations[0]).toBe("ses_1");
    // The died opener's close, then the finalizer's for the second session.
    expect(outcome.reasons).toEqual(["open_failed", "shutdown"]);
  });
});

describe("a model switch", () => {
  /**
   * The spine's claim that a switch never interleaves with an open. The open writes the row
   * with the model it opens on before its opening prompt, as the goal path's `beforePrompt`
   * does, and publishes its entry with that model; a switch that ran while the open was
   * parked in the prompt would be overwritten on one side or the other — the open's final
   * `live.set` puts back the entry it captured, on the old model, while the row says the
   * new one. Under the opening permit the switch waits, then finds the session live.
   */
  test("waits for an open in flight, and the row and the registry agree afterwards", async () => {
    const recorder = freshRecorder();
    const promptEntered = Effect.runSync(Deferred.make<void>());
    const promptGate = Effect.runSync(Deferred.make<void>());
    const recorded = recordModelSwitches();
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, { promptEntered, promptGate }),
      switchModel: recorded.switchModel,
    };
    const row = { model: "" };

    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        const opener = yield* Effect.forkChild(
          sessions.open<"opened" | "joined", unknown, never>({
            id: IMPORT,
            joined: () => Effect.succeed("joined" as const),
            refuse: (failure) => failure,
            prepare: Effect.succeed({
              ...plan,
              beforePrompt: (entry) =>
                Effect.sync(() => {
                  row.model = entry.model;
                }),
            }),
            opened: () => Effect.succeed("opened" as const),
          }),
        );
        yield* Deferred.await(promptEntered);
        const switcher = yield* Effect.forkChild(
          sessions.switchModel({
            id: IMPORT,
            prepare: Effect.succeed({
              instanceId: harness.instance.instanceId,
              model: "stub/other",
              options: undefined,
              meta: (meta: undefined) => meta,
              record: () =>
                Effect.sync(() => {
                  row.model = "stub/other";
                }),
            }),
          }),
        );
        // Every step a switch takes without the permit is synchronous, so a few yields are
        // enough for one that does not wait to have run to the end.
        for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
        const during = {
          switches: recorded.switches.length,
          row: row.model,
          switched: switcher.pollUnsafe() !== undefined,
        };
        yield* Deferred.succeed(promptGate, undefined);
        const opened = yield* Fiber.join(opener);
        const applied = yield* Fiber.join(switcher);
        return {
          during,
          opened,
          applied,
          registry: sessions.get(IMPORT)?.model,
        };
      }),
    );

    expect(outcome.result.during).toEqual({
      switches: 0,
      row: "stub/model",
      switched: false,
    });
    expect(outcome.result.opened).toBe("opened");
    expect(outcome.result.applied).toBe("live");
    expect(recorded.switches).toEqual([
      { sessionId: "ses_1", model: "stub/other", options: undefined },
    ]);
    expect(row.model).toBe("stub/other");
    expect(outcome.result.registry).toBe("stub/other");
  });
});

describe("a later message and a Stop (A6 F5)", () => {
  /** Opens the import's session on `harness` and returns its entry. */
  const opened = (
    sessions: LiveAgentSessions<undefined>,
    plan: OpenPlan<undefined>,
  ) =>
    Effect.gen(function* () {
      yield* opening(sessions, plan);
      const entry = sessions.ready(IMPORT);
      if (entry === undefined) throw new Error("the session did not open");
      return entry;
    });

  test("deliver passes the operator's urgency through to the harness as a steer", async () => {
    const recorded = recordPrompts();
    const harness = stubHarness({ prompt: recorded.prompt });
    await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        const entry = yield* opened(sessions, plan);
        yield* sessions.deliver(entry, "carry on", "queued");
        yield* sessions.deliver(entry, "now, please", "preemptive");
      }),
    );
    const steers = recorded.prompts.flatMap((each) =>
      each.delivery?._tag === "steer"
        ? [{ text: each.text, urgency: each.delivery.urgency }]
        : [],
    );
    expect(steers).toEqual([
      { text: "carry on", urgency: "queued" },
      { text: "now, please", urgency: "preemptive" },
    ]);
  });

  /*
   * U13 review 4: the header names the session's uploads folder as the only place an
   * attachment is, so the folder a driver is given must be exactly where `storeUploads`
   * wrote — the entry's own directory's `uploads/` — for a message with files and without.
   */
  test("deliver gives the harness the folder its files were stored in, files or none", async () => {
    const recorded = recordPrompts();
    const harness = stubHarness({ prompt: recorded.prompt });
    const directory = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          const entry = yield* opened(sessions, plan);
          yield* sessions.deliver(entry, "words only", "queued");
          yield* sessions.deliver(entry, "with a file", "queued", [
            {
              sentName: "notes.txt",
              name: "notes.txt",
              contentType: "text/plain",
              kind: "file",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("hi"),
            },
          ]);
          return entry.directory;
        }),
    );
    const sent = recorded.prompts.filter(
      (each) => each.attachments !== undefined,
    );
    const folder = join(directory.result, "uploads");
    expect(sent.map((each) => each.uploadsFolder)).toEqual(
      sent.map(() => folder),
    );
    const withFile = sent.find((each) => each.text === "with a file");
    expect(withFile?.attachments?.map((file) => file.path)).toEqual([
      join(folder, "notes.txt"),
    ]);
    expect(sent.map((each) => each.text)).toContain("words only");
  });

  test("a Stop of a running turn interrupts the harness and keeps the session, credential and all", async () => {
    const interrupted: string[] = [];
    const harness = stubHarness({
      interruptSession: (sessionId) =>
        Effect.sync(() => {
          interrupted.push(sessionId);
          return true;
        }),
    });
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          const entry = yield* opened(sessions, plan);
          const found = yield* sessions.interrupt(IMPORT);
          return {
            found: found._tag,
            working: found._tag === "interrupted" ? found.working : undefined,
            stillHeld: sessions.ready(IMPORT)?.scope === entry.scope,
            grants: yield* credentials.size,
          };
        }),
    );
    expect(interrupted).toEqual(["ses_stub_1"]);
    expect(outcome.result).toEqual({
      found: "interrupted",
      working: false,
      stillHeld: true,
      grants: 1,
    });
    // Closed by the layer's finalizer and nothing else: the Stop closed nothing.
    expect(outcome.reasons).toEqual(["shutdown"]);
  });

  test("a turn that does not go idle after the interrupt is reported still working", async () => {
    // Claude Code runs a message queued behind the stopped turn at once: the session is
    // busy again by the time the Stop is answered.
    const harness = stubHarness({
      interruptSession: () => Effect.succeed(true),
      waitForIdle: () => Effect.never,
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opened(sessions, plan);
        return yield* sessions.interrupt(IMPORT);
      }),
    );
    expect(outcome.result._tag).toBe("interrupted");
    if (outcome.result._tag === "interrupted") {
      expect(outcome.result.working).toBe(true);
    }
  }, 10_000);

  test("a Stop with nothing running is idle, and with nothing held is not live", async () => {
    const outcome = await withImporterSessions(
      stubHarness(),
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          const before = yield* sessions.interrupt(IMPORT);
          yield* opened(sessions, plan);
          const after = yield* sessions.interrupt(IMPORT);
          return { before: before._tag, after: after._tag };
        }),
    );
    expect(outcome.result).toEqual({ before: "not_live", after: "idle" });
  });

  test("a Stop that stopped only background work says so, and says when some of it may still run", async () => {
    // A6 F5's fifth review: no turn was running, a background agent was, and the answer
    // used to be "nothing was running" while it went on to act.
    const answer = (background: boolean) =>
      withImporterSessions(
        stubHarness({
          interruptSession: () => Effect.succeed("background" as const),
          sessionStatus: () =>
            Effect.succeed({ activity: "idle" as const, background }),
        }),
        ({ sessions, plan }) =>
          Effect.gen(function* () {
            yield* opened(sessions, plan);
            const found = yield* sessions.interrupt(IMPORT);
            return turnStopped({
              found,
              conversationId: IMPORT,
              what: `import ${IMPORT}`,
            });
          }),
      );
    const stopped = (await answer(false)).result;
    expect(stopped.outcome).toBe("background_stopped");
    expect(stopped.working).toBe(false);
    expect(stopped.detail).toContain("started in the background");
    expect(stopped.detail).toContain("stopped now");
    expect(stopped.detail).not.toContain("Nothing was running");
    const lingering = (await answer(true)).result;
    expect(lingering.outcome).toBe("background_stopped");
    expect(lingering.working).toBe(true);
    expect(lingering.detail).toContain("may still be running");
  });

  test("a turn's Stop says whether the background work beside it still runs, and an unreadable status is 'may still run' (A6 U6 review)", async () => {
    // Claude Code's interrupt stops the shells listed when it began, beside the turn: the
    // screen offering "Stop background work" must hear so with the answer.
    const answer = (status: AgentHarness["Service"]["sessionStatus"]) =>
      withImporterSessions(
        stubHarness({
          interruptSession: () => Effect.succeed(true),
          sessionStatus: status,
        }),
        ({ sessions, plan }) =>
          Effect.gen(function* () {
            yield* opened(sessions, plan);
            const found = yield* sessions.interrupt(IMPORT);
            return turnStopped({
              found,
              conversationId: IMPORT,
              what: "this session",
            });
          }),
      );
    const stopped = (
      await answer(() =>
        Effect.succeed({ activity: "idle" as const, background: false }),
      )
    ).result;
    expect(stopped.outcome).toBe("interrupted");
    expect(stopped.background).toBe(false);
    // Named as the operator sees it, never by its id.
    expect(stopped.detail).toStartWith(
      "Stopped the turn running in this session.",
    );
    expect(stopped.detail).not.toContain(IMPORT);
    const lingering = (
      await answer(() =>
        Effect.succeed({ activity: "idle" as const, background: true }),
      )
    ).result;
    expect(lingering.background).toBe(true);
    const unknown = (
      await answer(() =>
        Effect.fail(
          new HarnessTransportError({
            operation: "session.status",
            status: undefined,
            tag: undefined,
            detail: "no answer",
            cause: undefined,
          }),
        ),
      )
    ).result;
    expect(unknown.background).toBe(true);
  });

  test("status says what the harness says is running, including a turn no message started, and background work beside it (A6 U6)", async () => {
    const read = (
      sessionStatus: AgentHarness["Service"]["sessionStatus"],
      waitForIdle?: AgentHarness["Service"]["waitForIdle"],
    ) =>
      withImporterSessions(
        stubHarness({
          sessionStatus,
          ...(waitForIdle === undefined ? {} : { waitForIdle }),
        }),
        ({ sessions, plan }) =>
          Effect.gen(function* () {
            const before = yield* sessions.status(IMPORT);
            yield* opened(sessions, plan);
            // The opening prompt's idle watcher runs first, as it would before a poll.
            yield* Effect.sleep("10 millis");
            return { before, after: yield* sessions.status(IMPORT) };
          }),
      );
    const cliTurn = (
      await read(() =>
        Effect.succeed({ activity: "running" as const, background: false }),
      )
    ).result;
    expect(cliTurn.before).toEqual({ _tag: "not_live" });
    expect(cliTurn.after).toEqual({
      _tag: "live",
      running: true,
      background: false,
      uncertain: false,
    });
    const backgroundOnly = (
      await read(() =>
        Effect.succeed({ activity: "idle" as const, background: true }),
      )
    ).result;
    expect(backgroundOnly.after).toEqual({
      _tag: "live",
      running: false,
      background: true,
      uncertain: false,
    });
    // A harness that cannot answer: the registry's own account — a prompt it delivered that
    // has not gone idle — and nothing claimed about background work.
    const unreachable = (
      await read(
        () =>
          Effect.fail(
            new HarnessTransportError({
              operation: "session.status",
              status: undefined,
              tag: undefined,
              detail: "no answer",
              cause: undefined,
            }),
          ),
        () => Effect.never,
      )
    ).result;
    expect(unreachable.after).toEqual({
      _tag: "live",
      running: true,
      background: false,
      uncertain: true,
    });
  });

  test("a harness that will not acknowledge the Stop fails it, and the session is let go as refused", async () => {
    const harness = stubHarness({
      interruptSession: () =>
        Effect.fail(
          new HarnessTransportError({
            operation: "session.interrupt",
            status: undefined,
            tag: undefined,
            detail: "no answer",
            cause: undefined,
          }),
        ),
    });
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          const failure = yield* Effect.flip(sessions.interrupt(IMPORT));
          return {
            failure: failure._tag,
            held: sessions.get(IMPORT) !== undefined,
            grants: yield* credentials.size,
          };
        }),
    );
    expect(outcome.result).toEqual({
      failure: "HarnessTransportError",
      held: false,
      grants: 0,
    });
    expect(outcome.reasons).toEqual(["refused"]);
  });

  test("a Stop while the opening prompt is in flight waits for it, then stops that turn", async () => {
    const recorder = freshRecorder();
    const promptEntered = Effect.runSync(Deferred.make<void>());
    const promptGate = Effect.runSync(Deferred.make<void>());
    const interrupted: string[] = [];
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, { promptEntered, promptGate }),
      interruptSession: (sessionId) =>
        Effect.sync(() => {
          interrupted.push(sessionId);
          return true;
        }),
    };
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        const opener = yield* Effect.forkChild(opening(sessions, plan));
        yield* Deferred.await(promptEntered);
        const stopper = yield* Effect.forkChild(sessions.interrupt(IMPORT));
        for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
        const askedEarly = interrupted.length;
        yield* Deferred.succeed(promptGate, undefined);
        yield* Fiber.join(opener);
        const found = yield* Fiber.join(stopper);
        return { askedEarly, found: found._tag };
      }),
    );
    expect(outcome.result).toEqual({ askedEarly: 0, found: "interrupted" });
    expect(interrupted).toEqual(["ses_1"]);
  });
});

/* ── Closing ends the harness session (A6 F5, from its review) ────────────────── */

describe("every close ends the harness session", () => {
  /*
   * A conversation's session does not end itself: a Claude Code query stays open between
   * turns and across a Stop, and a Pi process runs until it is told to stop. Before
   * this, a close revoked the credential and unregistered the MCP server and left the agent
   * running — a review watched an ended import's CLI dequeue a follow-up and run `curl`.
   */
  const refusal = () =>
    new HarnessTransportError({
      operation: "session.prompt",
      status: undefined,
      tag: undefined,
      detail: "no answer",
      cause: undefined,
    });

  test("an operator's close ends it once, before the registration is taken back", async () => {
    const recorder = freshRecorder();
    const outcome = await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          yield* sessions.close(IMPORT, "operator");
          return [...recorder.trail];
        }),
    );
    // Ended first, so the agent has stopped before its authority goes; and once, although
    // the scope's own release would end it too.
    expect(outcome.result).toEqual(["end:ses_1", "unregister:ses_1"]);
    expect(recorder.ended).toEqual(["ses_1"]);
    expect(outcome.reasons).toEqual(["operator"]);
  });

  test("a message the harness refuses ends it, as refused", async () => {
    const recorder = freshRecorder();
    const base = gatedHarness(recorder, {});
    const harness: AgentHarness["Service"] = {
      ...base,
      prompt: (sessionId, text, delivery) =>
        delivery?._tag === "steer"
          ? Effect.fail(refusal())
          : base.prompt(sessionId, text, delivery),
    };
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        yield* Effect.flip(sessions.deliver(entry, "carry on", "queued"));
        return [...recorder.ended];
      }),
    );
    expect(outcome.result).toEqual(["ses_1"]);
    expect(outcome.reasons).toEqual(["refused"]);
  });

  test("a message or a Stop into a session the harness no longer holds ends it as process_gone (slice 3 fix 2, L2)", async () => {
    // Both drivers' answer for a session whose process ended on its own; the bare 404 too.
    const gone = (status: number | undefined, tag: string | undefined) =>
      new HarnessTransportError({
        operation: "session.prompt",
        status,
        tag,
        detail: "the session's process is gone",
        cause: undefined,
      });
    for (const failure of [
      gone(404, SESSION_NOT_FOUND_TAG),
      gone(undefined, SESSION_NOT_FOUND_TAG),
      gone(404, undefined),
    ]) {
      const recorder = freshRecorder();
      const base = gatedHarness(recorder, {});
      const message: AgentHarness["Service"] = {
        ...base,
        prompt: (sessionId, text, delivery) =>
          delivery?._tag === "steer"
            ? Effect.fail(failure)
            : base.prompt(sessionId, text, delivery),
      };
      const sent = await withImporterSessions(message, ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          return yield* Effect.flip(sessions.deliver(entry, "back?", "queued"));
        }),
      );
      expect(sent.result).toBe(failure);
      expect(sent.reasons).toEqual(["process_gone"]);

      const stop: AgentHarness["Service"] = {
        ...gatedHarness(freshRecorder(), {}),
        interruptSession: () => Effect.fail(failure),
      };
      const stopped = await withImporterSessions(stop, ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          yield* Effect.flip(sessions.interrupt(IMPORT));
        }),
      );
      expect(stopped.reasons).toEqual(["process_gone"]);
    }
  });

  test("a Stop the harness will not acknowledge ends it, as refused", async () => {
    const recorder = freshRecorder();
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, {}),
      interruptSession: () => Effect.fail(refusal()),
    };
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        yield* Effect.flip(sessions.interrupt(IMPORT));
        return [...recorder.ended];
      }),
    );
    expect(outcome.result).toEqual(["ses_1"]);
    expect(outcome.reasons).toEqual(["refused"]);
  });

  test("the layer's finalizer ends every session it closes", async () => {
    const recorder = freshRecorder();
    const outcome = await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          return [...recorder.ended];
        }),
    );
    expect(outcome.result).toEqual([]);
    expect(recorder.ended).toEqual(["ses_1"]);
    expect(outcome.reasons).toEqual(["shutdown"]);
  });

  test("a session built and never published is ended with its scope", async () => {
    // The registration fails after `createSession` has made the session: nothing is in the
    // map, so only the scope's own release can end it.
    const recorder = freshRecorder();
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, {}),
      registerMcpServer: () =>
        Effect.fail(
          new HarnessTransportError({
            operation: "mcp.add",
            status: undefined,
            tag: undefined,
            detail: "no answer",
            cause: undefined,
          }),
        ),
    };
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(opening(sessions, plan));
        return { refused: refused !== undefined, ended: [...recorder.ended] };
      }),
    );
    expect(outcome.result).toEqual({ refused: true, ended: ["ses_1"] });
    expect(outcome.afterRelease).toBe(0);
  });

  test("a harness that cannot be reached to end it does not stop the close", async () => {
    const recorder = freshRecorder();
    const harness: AgentHarness["Service"] = {
      ...gatedHarness(recorder, {}),
      endSession: () => Effect.fail(refusal()),
    };
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          yield* sessions.close(IMPORT, "operator");
          return {
            grants: yield* credentials.size,
            held: sessions.get(IMPORT) !== undefined,
          };
        }),
    );
    // The authority goes either way: the failure is logged, not raised.
    expect(outcome.result).toEqual({ grants: 0, held: false });
    expect(recorder.unregistrations).toEqual(["ses_1"]);
  });
});

/* ── What a Stop says about a message sent behind the turn (A6 F5 review) ─────── */

describe("a Stop's answer about a follow-up", () => {
  /**
   * A harness that is busy from a prompt until the test settles it, and whose interrupt
   * settles it — the measured behaviour of both harnesses for the turn that was stopped.
   * `waitForIdle` answers at once when nothing is running, as the real ones do.
   */
  const turnHarness = (
    overrides: Partial<AgentHarness["Service"]> = {},
  ): {
    readonly harness: AgentHarness["Service"];
    readonly settle: Effect.Effect<void>;
  } => {
    let idle: Deferred.Deferred<void> | undefined;
    const settle = Effect.suspend(() => {
      const ending = idle;
      idle = undefined;
      return ending === undefined
        ? Effect.void
        : Effect.asVoid(Deferred.succeed(ending, undefined));
    });
    return {
      settle,
      harness: stubHarness({
        prompt: () =>
          Effect.sync(() => {
            idle ??= Effect.runSync(Deferred.make<void>());
            return { delivered: true };
          }),
        waitForIdle: () =>
          Effect.suspend(() =>
            idle === undefined ? Effect.void : Deferred.await(idle),
          ),
        interruptSession: () => Effect.as(settle, true),
        ...overrides,
      }),
    };
  };

  const stopOf = (
    sessions: LiveAgentSessions<undefined>,
  ): Effect.Effect<
    {
      readonly detail: string;
      readonly working: boolean;
      readonly followUp: boolean | undefined;
    },
    unknown
  > =>
    Effect.map(sessions.interrupt(IMPORT), (found) => ({
      ...turnStopped({
        found,
        conversationId: IMPORT,
        what: `import ${IMPORT}`,
      }),
      followUp: found._tag === "interrupted" ? found.followUp : undefined,
    }));

  test("a message sent while the turn ran is a follow-up, and Claude Code is said to be answering it", async () => {
    // `runs`: the harness goes straight on to the follow-up, so the conversation is busy.
    const { harness } = turnHarness({
      interruptSession: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        yield* sessions.deliver(entry, "and the API hosts", "queued");
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(true);
    expect(outcome.result.working).toBe(true);
    expect(outcome.result.detail).toContain(
      "went straight on to a message you sent",
    );
  }, 10_000);

  test("bit's own message sent while the turn ran is not a follow-up: the Stop claims no message the operator sent (PC fix 2, R2-3)", async () => {
    const prompts: Array<{ readonly slot: string | undefined }> = [];
    const { harness } = turnHarness({
      prompt: (_sessionId, _text, delivery) =>
        Effect.sync(() => {
          prompts.push({
            slot: delivery?._tag === "steer" ? delivery.slot : undefined,
          });
          return { delivered: true };
        }),
      // The turn outlives the Stop, as Claude Code's does when it goes on to a queued message.
      waitForIdle: () => Effect.never,
      interruptSession: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        const sent = yield* sessions.deliver(
          entry,
          "what you must not lose",
          "next_step",
          undefined,
          undefined,
          "after-compaction",
        );
        return { sent, stop: yield* stopOf(sessions) };
      }),
    );
    expect(prompts.map((prompt) => prompt.slot)).toEqual([
      undefined,
      "after-compaction",
    ]);
    expect(outcome.result.sent.delivered).toBe(true);
    expect(outcome.result.stop.followUp).toBe(false);
    expect(outcome.result.stop.working).toBe(true);
    expect(outcome.result.stop.detail).toContain("still finishing");
    expect(outcome.result.stop.detail).not.toContain("message you sent");
  }, 10_000);

  test("a message of bit's own the harness held back is reported as not delivered, and the session is kept (PC fix 2, R2-3)", async () => {
    let held = false;
    const { harness } = turnHarness({
      prompt: (_sessionId, _text, delivery) =>
        Effect.sync(() =>
          delivery?._tag === "steer" && delivery.slot !== undefined && held
            ? { delivered: false }
            : { delivered: true },
        ),
      interruptSession: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        held = true;
        const sent = yield* sessions.deliver(
          entry,
          "what you must not lose",
          "next_step",
          undefined,
          undefined,
          "after-compaction",
        );
        return { sent, kept: sessions.ready(IMPORT) !== undefined };
      }),
    );
    expect(outcome.result.sent.delivered).toBe(false);
    expect(outcome.result.kept).toBe(true);
  }, 10_000);

  test("with nothing sent behind it, a turn still busy after the Stop is still finishing — no message is claimed", async () => {
    const { harness } = turnHarness({
      interruptSession: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(false);
    expect(outcome.result.working).toBe(true);
    expect(outcome.result.detail).toContain("still finishing");
    expect(outcome.result.detail).not.toContain("message you sent");
  }, 10_000);

  test("a message sent after the conversation went idle started the turn, so it is not a follow-up", async () => {
    const { harness, settle } = turnHarness();
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        // The opening turn ends, and the spine's watcher sees it.
        yield* settle;
        for (let step = 0; step < 10; step += 1) yield* Effect.yieldNow;
        yield* sessions.deliver(entry, "now the API hosts", "queued");
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(false);
    expect(outcome.result.working).toBe(false);
    expect(outcome.result.detail).toContain("next message carries");
  });

  test("on a harness that holds it, the operator is told the message is held for their next one", async () => {
    // Pi: the interrupted turn goes idle and the follow-up stays in its queue.
    const { harness } = turnHarness({
      queuedOnInterrupt: "held",
      holding: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        yield* sessions.deliver(entry, "and the API hosts", "queued");
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(true);
    expect(outcome.result.working).toBe(false);
    expect(outcome.result.detail).toContain("has not been answered");
    expect(outcome.result.detail).toContain("ahead of your next message");
  });

  test("on a harness that holds it, a Stop of the follow-up that had become the turn does not claim it is held", async () => {
    /*
     * A harness can start a queued message the moment the turn ahead of it finishes, with no
     * idle between, so the spine still counts it as a follow-up when the operator stops it.
     * The queue is empty — the message is the turn that was stopped — and the harness says so.
     */
    const { harness } = turnHarness({
      queuedOnInterrupt: "held",
      holding: () => Effect.succeed(false),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        yield* sessions.deliver(entry, "and the API hosts", "queued");
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(false);
    expect(outcome.result.detail).not.toContain("has not been answered");
    expect(outcome.result.detail).not.toContain("message you sent");
  });

  /** A follow-up the harness ran inside the settle, its last turn ending `lastOutcome`. */
  const followUpEnded = (lastOutcome: TerminalOutcome | undefined) =>
    withImporterSessions(
      turnHarness({
        sessionStatus: () =>
          Effect.succeed({
            activity: "idle" as const,
            ...(lastOutcome === undefined ? {} : { outcome: lastOutcome }),
          }),
      }).harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          yield* sessions.deliver(entry, "and the API hosts", "preemptive");
          return yield* stopOf(sessions);
        }),
    );

  test("a follow-up Claude Code went on to and finished inside the settle is said to have been answered", async () => {
    // `runs`, and the interrupt settles everything: the follow-up ran and is done by the
    // time the Stop is answered, its turn a success, so it has answered it.
    const outcome = await followUpEnded("succeeded");
    expect(outcome.result.followUp).toBe(true);
    expect(outcome.result.working).toBe(false);
    expect(outcome.result.detail).toContain(
      "went straight on to the message you sent while that turn ran, and has answered it",
    );
  });

  test("U6 review 3: a follow-up whose own turn the Stop ended is not said to have been answered", async () => {
    // A Send now that cut the turn before it wrote anything is taken at once, and a Stop
    // just after lands on the Send now's turn: Claude Code reports it `interrupted`.
    const outcome = await followUpEnded("interrupted");
    expect(outcome.result.followUp).toBe(true);
    expect(outcome.result.working).toBe(false);
    expect(outcome.result.detail).not.toContain("answered it");
    expect(outcome.result.detail).toContain(
      "the stop ended that turn too, before it answered",
    );
  });

  test("U6 review 3: a follow-up whose last turn could not be read is claimed neither answered nor stopped", async () => {
    for (const lastOutcome of [undefined, "failed"] as const) {
      const outcome = await followUpEnded(lastOutcome);
      expect(outcome.result.detail).not.toContain("answered it");
      expect(outcome.result.detail).not.toContain("ended that turn too");
      expect(outcome.result.detail).toContain("is quiet now");
    }
  });

  test("an idle the watcher saw before a later message landed does not clear that message's turn", async () => {
    /*
     * Each turn has its own idle here, as on a real harness, and the answer to the
     * watcher's first wait is still in flight — an idle is an answer that takes time — when
     * the next message is accepted. The watcher must then wait again, for that message's
     * turn, rather than mark the session quiet while it runs: otherwise a message sent
     * behind *it* is not counted, and a Stop says there was none.
     */
    let current: Deferred.Deferred<void> | undefined;
    let waits = 0;
    const answerInFlight = Effect.runSync(Deferred.make<void>());
    const harness = stubHarness({
      prompt: () =>
        Effect.sync(() => {
          current ??= Effect.runSync(Deferred.make<void>());
          return { delivered: true };
        }),
      waitForIdle: () =>
        Effect.suspend(() => {
          waits += 1;
          const turn = current;
          const waited =
            turn === undefined ? Effect.void : Deferred.await(turn);
          // The first wait's answer arrives only when the test lets it.
          return waits === 1
            ? Effect.andThen(waited, Deferred.await(answerInFlight))
            : waited;
        }),
      // Stopped, and still busy after: the message behind it is running.
      interruptSession: () => Effect.succeed(true),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        yield* opening(sessions, plan);
        const entry = sessions.ready(IMPORT);
        if (entry === undefined) return yield* Effect.die("not opened");
        for (let step = 0; step < 10; step += 1) yield* Effect.yieldNow;
        // The opening turn ends; the watcher's answer about it is on its way.
        const ending = current;
        current = undefined;
        if (ending !== undefined) yield* Deferred.succeed(ending, undefined);
        // A message lands, and starts a turn of its own, before that answer arrives.
        yield* sessions.deliver(entry, "now the API hosts", "queued");
        yield* Deferred.succeed(answerInFlight, undefined);
        for (let step = 0; step < 10; step += 1) yield* Effect.yieldNow;
        // A message sent behind that turn, which is a follow-up.
        yield* sessions.deliver(entry, "and the mail hosts", "queued");
        return yield* stopOf(sessions);
      }),
    );
    expect(outcome.result.followUp).toBe(true);
    expect(outcome.result.working).toBe(true);
  }, 10_000);
});

/* ── Closing against a resume, and against a harness that has stopped answering ── */

describe("closing, against a resume and against a hung harness (A6 F5, second review)", () => {
  test("an earlier opening's close that lands while a resume of its session is being built ends only its own", async () => {
    /*
     * The race the review found uncovered: the old close has taken the entry out of the map
     * and not yet ended the harness session, and a resumed open under the same session id
     * has created its session and not yet published it. Ending by id would end the new
     * session and leave the old one running; ending by the opening's own ref does neither.
     */
    const refs: SessionRef[] = [];
    const endedRefs: string[] = [];
    let registers = 0;
    const narratorInterrupted = Effect.runSync(Deferred.make<void>());
    const narratorGo = Effect.runSync(Deferred.make<void>());
    const secondRegistering = Effect.runSync(Deferred.make<void>());
    const secondGo = Effect.runSync(Deferred.make<void>());
    const harness = stubHarness({
      createSession: (input) =>
        Effect.sync(() => {
          const ref: SessionRef = {
            id: input.resume ?? input.sessionId ?? "ses_unchosen",
          };
          refs.push(ref);
          return ref;
        }),
      registerMcpServer: () =>
        Effect.gen(function* () {
          registers += 1;
          if (registers === 2) {
            yield* Deferred.succeed(secondRegistering, undefined);
            yield* Deferred.await(secondGo);
          }
        }),
      endSession: (ref) =>
        Effect.sync(() => {
          endedRefs.push(
            ref === refs[0]
              ? "first"
              : ref === refs[1]
                ? "second"
                : `by id ${ref.id}`,
          );
        }),
    });
    const outcome = await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        const openWith = (each: OpenPlan<undefined>) =>
          sessions.open<"opened" | "joined", unknown, never>({
            id: IMPORT,
            joined: () => Effect.succeed("joined" as const),
            refuse: (failure) => failure,
            prepare: Effect.succeed(each),
            opened: () => Effect.succeed("opened" as const),
          });
        // The first opening's narrator holds its interruption, which parks its close
        // after the entry has left the map and before the harness session is ended.
        yield* openWith({
          ...plan,
          narrate: () =>
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.andThen(
                  Deferred.succeed(narratorInterrupted, undefined),
                  Deferred.await(narratorGo),
                ),
              ),
            ),
        });
        for (let step = 0; step < 10; step += 1) yield* Effect.yieldNow;
        const closing = yield* Effect.forkChild(
          sessions.close(IMPORT, "operator"),
        );
        yield* Deferred.await(narratorInterrupted);
        // The resume: same session, a fresh opening, parked before it publishes.
        const reopening = yield* Effect.forkChild(
          openWith({ ...plan, resume: plan.sessionId }),
        );
        yield* Deferred.await(secondRegistering);
        yield* Deferred.succeed(narratorGo, undefined);
        yield* Fiber.join(closing);
        const endedByClose = [...endedRefs];
        yield* Deferred.succeed(secondGo, undefined);
        const reopened = yield* Fiber.join(reopening);
        return {
          endedByClose,
          reopened,
          held: sessions.ready(IMPORT) !== undefined,
        };
      }),
    );
    expect(outcome.result).toEqual({
      endedByClose: ["first"],
      reopened: "opened",
      held: true,
    });
    // The second opening is ended by the layer's finalizer, by its own ref.
    expect(endedRefs).toEqual(["first", "second"]);
  });

  test("the layer's finalizer closes its sessions at once, not one control timeout after another", async () => {
    // Each end takes as long as a harness that has stopped answering would, here scaled
    // down: closed in turn, three of them would take three times as long.
    const harness = stubHarness({
      newSessionId: (() => {
        let minted = 0;
        return () => {
          minted += 1;
          return `ses_${String(minted)}`;
        };
      })(),
      endSession: () => Effect.sleep("300 millis"),
    });
    let closingFrom = 0;
    await withImporterSessions(harness, ({ sessions, plan }) =>
      Effect.gen(function* () {
        for (const id of ["imp_a", "imp_b", "imp_c"]) {
          yield* sessions.open<"opened" | "joined", unknown, never>({
            id,
            joined: () => Effect.succeed("joined" as const),
            refuse: (failure) => failure,
            prepare: Effect.succeed({
              ...plan,
              sessionId: harness.newSessionId(),
            }),
            opened: () => Effect.succeed("opened" as const),
          });
        }
        closingFrom = Date.now();
      }),
    );
    const took = Date.now() - closingFrom;
    expect(SHUTDOWN_CLOSE_CONCURRENCY).toBeGreaterThanOrEqual(3);
    expect(took).toBeLessThan(650);
  }, 10_000);
});

/* ── The durable turn mark (goal port P5, P4 review 2 L1/L2) ─────────────────────── */

describe("a turn marked in flight for a restart", () => {
  /** Lets every forked watcher run as far as it can. */
  const settleFibers = Effect.gen(function* () {
    for (let step = 0; step < 20; step += 1) yield* Effect.yieldNow;
  });

  /**
   * One idle per turn, opened by each prompt and settled by the test, as on a real harness;
   * `waitForIdle` answers at once when nothing is running.
   */
  const perTurnHarness = (overrides: Partial<AgentHarness["Service"]> = {}) => {
    let current: Deferred.Deferred<void> | undefined;
    const endTurn = Effect.suspend(() => {
      const ending = current;
      current = undefined;
      return ending === undefined
        ? Effect.void
        : Effect.asVoid(Deferred.succeed(ending, undefined));
    });
    const harness = stubHarness({
      prompt: () =>
        Effect.sync(() => {
          current ??= Effect.runSync(Deferred.make<void>());
          return { delivered: true };
        }),
      waitForIdle: () =>
        Effect.suspend(() =>
          current === undefined ? Effect.void : Deferred.await(current),
        ),
      ...overrides,
    });
    return { harness, endTurn };
  };

  test("a follow-up sent after the conversation went idle is marked before it goes, and settled when its turn ends (E)", async () => {
    const turns = turnMarksRecorder();
    const { harness, endTurn } = perTurnHarness();
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          const sessionId = entry.sessionId;
          const openingMarked = turns.marked.has(sessionId);
          yield* endTurn;
          yield* settleFibers;
          const afterOpening = turns.marked.has(sessionId);
          yield* sessions.deliver(entry, "and the API hosts", "queued");
          const followUpMarked = turns.marked.has(sessionId);
          yield* endTurn;
          yield* settleFibers;
          return {
            sessionId,
            openingMarked,
            afterOpening,
            followUpMarked,
            afterFollowUp: turns.marked.has(sessionId),
          };
        }),
      { turns },
    );
    expect(outcome.result.openingMarked).toBe(true);
    expect(outcome.result.afterOpening).toBe(false);
    expect(outcome.result.followUpMarked).toBe(true);
    expect(outcome.result.afterFollowUp).toBe(false);
    const id = outcome.result.sessionId;
    expect(turns.trail.slice(0, 4)).toEqual([
      `open:${id}`,
      `settled:${id}`,
      `open:${id}`,
      `settled:${id}`,
    ]);
  });

  test("bit's own message writes no turn mark: a restart owes it no note (PC fix 2, R2-3)", async () => {
    const turns = turnMarksRecorder();
    const { harness, endTurn } = perTurnHarness();
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          const sessionId = entry.sessionId;
          yield* endTurn;
          yield* settleFibers;
          yield* sessions.deliver(
            entry,
            "what you must not lose",
            "next_step",
            undefined,
            undefined,
            "after-compaction",
          );
          const ownMarked = turns.marked.has(sessionId);
          yield* endTurn;
          yield* settleFibers;
          // The operator's next message is marked as ever.
          yield* sessions.deliver(entry, "and the API hosts", "queued");
          return {
            sessionId,
            ownMarked,
            operatorMarked: turns.marked.has(sessionId),
          };
        }),
      { turns },
    );
    expect(outcome.result.ownMarked).toBe(false);
    expect(outcome.result.operatorMarked).toBe(true);
    // Two marks were written: the opening prompt's and the operator's message's.
    const id = outcome.result.sessionId;
    expect(turns.trail.filter((step) => step === `open:${id}`)).toHaveLength(2);
    expect(turns.trail[turns.trail.length - 1]).toBe(`open:${id}`);
  });

  test("a wait for idle that fails — the CLI or Pi gone mid-turn — keeps the mark, so a restart owes the turn its note (B)", async () => {
    const turns = turnMarksRecorder();
    const gone = Effect.runSync(Deferred.make<void>());
    const harness = stubHarness({
      prompt: () => Effect.succeed({ delivered: true }),
      waitForIdle: () =>
        Effect.andThen(
          Deferred.await(gone),
          Effect.fail(
            new HarnessTransportError({
              operation: "waitForIdle",
              status: undefined,
              tag: "SessionProcessGone",
              detail: "the process holding the session exited",
              cause: undefined,
            }),
          ),
        ),
    });
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          yield* settleFibers;
          yield* Deferred.succeed(gone, undefined);
          yield* settleFibers;
          return {
            sessionId: entry.sessionId,
            marked: turns.marked.has(entry.sessionId),
          };
        }),
      { turns },
    );
    expect(outcome.result.marked).toBe(true);
    expect(turns.trail).toEqual([`open:${outcome.result.sessionId}`]);
  });

  test("an idle the earlier turn's watcher sees while a follow-up is being accepted does not take the follow-up's mark (L2)", async () => {
    /*
     * The follow-up's mark is written before its prompt is accepted, and the epoch moves
     * only on acceptance. The earlier turn ends in exactly that window — the harness's
     * accept is parked — so the watcher sees idle with the epoch unchanged. It must not
     * settle: the mark is the follow-up's, whose turn has not even started.
     */
    const turns = turnMarksRecorder();
    let current: Deferred.Deferred<void> | undefined;
    const acceptEntered = Effect.runSync(Deferred.make<void>());
    const acceptGate = Effect.runSync(Deferred.make<void>());
    const harness = stubHarness({
      prompt: (_sessionId, _text, delivery = { _tag: "open" as const }) =>
        Effect.gen(function* () {
          if (delivery._tag !== "open") {
            yield* Deferred.succeed(acceptEntered, undefined);
            yield* Deferred.await(acceptGate);
          }
          current ??= Effect.runSync(Deferred.make<void>());
          return { delivered: true };
        }),
      waitForIdle: () =>
        Effect.suspend(() =>
          current === undefined ? Effect.void : Deferred.await(current),
        ),
    });
    const endTurn = Effect.suspend(() => {
      const ending = current;
      current = undefined;
      return ending === undefined
        ? Effect.void
        : Effect.asVoid(Deferred.succeed(ending, undefined));
    });
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          yield* settleFibers;
          const delivering = yield* Effect.forkChild(
            sessions.deliver(entry, "and the API hosts", "queued"),
          );
          yield* Deferred.await(acceptEntered);
          // The opening turn ends now, with the follow-up's mark written and its prompt
          // not yet accepted.
          yield* endTurn;
          yield* settleFibers;
          const inWindow = turns.marked.has(entry.sessionId);
          yield* Deferred.succeed(acceptGate, undefined);
          yield* Fiber.join(delivering);
          yield* settleFibers;
          const whileFollowUpRuns = turns.marked.has(entry.sessionId);
          yield* endTurn;
          yield* settleFibers;
          return {
            inWindow,
            whileFollowUpRuns,
            afterFollowUp: turns.marked.has(entry.sessionId),
          };
        }),
      { turns },
    );
    expect(outcome.result.inWindow).toBe(true);
    expect(outcome.result.whileFollowUpRuns).toBe(true);
    expect(outcome.result.afterFollowUp).toBe(false);
  });

  test("a follow-up marked between the earlier turn's settle check and its delete keeps its mark (P5 review F3)", async () => {
    /*
     * The earlier turn's watcher has checked that no mark was written since its wait began
     * and is on its way to the store — parked here where the store's open and statement are.
     * The follow-up's mark goes in then. The delete names the earlier mark, so the
     * follow-up's stays until its own turn ends.
     */
    const settleEntered = Effect.runSync(Deferred.make<void>());
    const settleGate = Effect.runSync(Deferred.make<void>());
    let parked = false;
    const turns = turnMarksRecorder(
      Effect.suspend(() => {
        if (parked) return Effect.void;
        parked = true;
        return Effect.andThen(
          Deferred.succeed(settleEntered, undefined),
          Deferred.await(settleGate),
        );
      }),
    );
    const { harness, endTurn } = perTurnHarness();
    const outcome = await withImporterSessions(
      harness,
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opening(sessions, plan);
          const entry = sessions.ready(IMPORT);
          if (entry === undefined) return yield* Effect.die("not opened");
          yield* endTurn;
          yield* Deferred.await(settleEntered);
          // The opening turn's settle is past its check; the follow-up is marked now.
          yield* sessions.deliver(entry, "and the API hosts", "queued");
          yield* Deferred.succeed(settleGate, undefined);
          yield* settleFibers;
          const whileFollowUpRuns = turns.marked.has(entry.sessionId);
          yield* endTurn;
          yield* settleFibers;
          return {
            whileFollowUpRuns,
            afterFollowUp: turns.marked.has(entry.sessionId),
          };
        }),
      { turns },
    );
    expect(outcome.result.whileFollowUpRuns).toBe(true);
    expect(outcome.result.afterFollowUp).toBe(false);
  });
});

/* ── A session nobody uses ───────────────────────────────────────────────────── */

describe("a session nobody uses is closed, and only then", () => {
  const HOUR = 3_600_000;
  const MINUTE = 60_000;
  const settled = Effect.gen(function* () {
    for (let step = 0; step < 50; step += 1) yield* Effect.yieldNow;
  });
  /** Moves the test's clock a minute at a time, letting each look at the sessions finish. */
  const pass = (ms: number) =>
    Effect.gen(function* () {
      for (let gone = 0; gone < ms; gone += MINUTE) {
        yield* TestClock.adjust(MINUTE);
        yield* settled;
      }
    });
  const opened = (
    sessions: LiveAgentSessions<undefined>,
    plan: OpenPlan<undefined>,
  ) =>
    Effect.gen(function* () {
      yield* opening(sessions, plan);
      yield* settled;
      const entry = sessions.ready(IMPORT);
      return entry ?? (yield* Effect.die("not opened"));
    });

  test("after the idle time its harness session is ended and its credential revoked, as idle", async () => {
    const recorder = freshRecorder();
    const outcome = await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan, credentials }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          yield* pass(HOUR - MINUTE);
          const before = sessions.get(IMPORT) !== undefined;
          yield* pass(3 * MINUTE);
          return {
            before,
            after: sessions.get(IMPORT) !== undefined,
            ended: [...recorder.ended],
            grants: yield* credentials.size,
            why: sessions.departure(IMPORT),
          };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({
      before: true,
      after: false,
      ended: ["ses_1"],
      grants: 0,
      why: "idle",
    });
    expect(outcome.reasons).toEqual(["idle"]);
    // Whoever shows the session is told once, when the close is over.
    expect(outcome.told).toEqual([IMPORT]);
    expect(outcome.toldAtClose).toEqual([0]);
  });

  test("a session whose process had ended is closed as that, not as unused", async () => {
    const outcome = await withImporterSessions(
      {
        ...gatedHarness(freshRecorder(), {}),
        sessionStatus: () =>
          Effect.succeed({ activity: "idle" as const, gone: true }),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          yield* pass(HOUR + 2 * MINUTE);
          return sessions.departure(IMPORT);
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toBe("process_gone");
    expect(outcome.reasons).toEqual(["process_gone"]);
  });

  test("work seen only by a look, with no message sent, starts the time again", async () => {
    const state = { on: false };
    const outcome = await withImporterSessions(
      {
        ...gatedHarness(freshRecorder(), {}),
        sessionStatus: () =>
          Effect.sync(() => ({
            activity: state.on ? ("running" as const) : ("idle" as const),
          })),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          yield* pass(50 * MINUTE);
          state.on = true;
          yield* pass(2 * MINUTE);
          state.on = false;
          yield* pass(50 * MINUTE);
          const held = sessions.get(IMPORT) !== undefined;
          yield* pass(15 * MINUTE);
          return { held, after: sessions.get(IMPORT) !== undefined };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({ held: true, after: false });
  });

  test("a Stop on its way into the harness keeps it, however long the harness takes", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const outcome = await withImporterSessions(
      {
        ...gatedHarness(freshRecorder(), {}),
        interruptSession: () => Effect.as(Deferred.await(gate), false as const),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          const stop = yield* Effect.forkChild(sessions.interrupt(IMPORT));
          yield* pass(2 * HOUR);
          const during = sessions.get(IMPORT) !== undefined;
          yield* Deferred.succeed(gate, undefined);
          return { during, stop: (yield* Fiber.join(stop))._tag };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({ during: true, stop: "idle" });
  });

  test("a Stop that meets the close is not sent to the ending session", async () => {
    const base = gatedHarness(freshRecorder(), {});
    const ending = Effect.runSync(Deferred.make<void>());
    const gate = Effect.runSync(Deferred.make<void>());
    let interrupts = 0;
    const outcome = await withImporterSessions(
      {
        ...base,
        endSession: (session) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(ending, undefined);
            yield* Deferred.await(gate);
            yield* base.endSession(session);
          }),
        interruptSession: () =>
          Effect.sync(() => {
            interrupts += 1;
            return true as const;
          }),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          yield* pass(HOUR + 2 * MINUTE);
          yield* Deferred.await(ending);
          const stop = yield* sessions.interrupt(IMPORT);
          yield* Deferred.succeed(gate, undefined);
          return stop._tag;
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toBe("not_live");
    expect(interrupts).toBe(0);
  });

  test("without an idle time a session is held", async () => {
    const recorder = freshRecorder();
    const outcome = await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          yield* opened(sessions, plan);
          return [...recorder.ended];
        }),
    );
    expect(outcome.result).toEqual([]);
  });

  test("a message starts the time again", async () => {
    const recorder = freshRecorder();
    const outcome = await withImporterSessions(
      gatedHarness(recorder, {}),
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          const entry = yield* opened(sessions, plan);
          yield* pass(50 * MINUTE);
          yield* sessions.deliver(entry, "still here", "queued");
          yield* settled;
          yield* pass(50 * MINUTE);
          const held = sessions.get(IMPORT) !== undefined;
          yield* pass(15 * MINUTE);
          return { held, after: sessions.get(IMPORT) !== undefined };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({ held: true, after: false });
  });

  // What keeps a session, each on its own, and the time counted from when it is over.
  const keeps: readonly (readonly [
    string,
    (state: { on: boolean }) => {
      readonly over?: Partial<AgentHarness["Service"]>;
      readonly holds?: () => boolean;
    },
  ])[] = [
    [
      "a turn the harness runs, whoever began it",
      (state) => ({
        over: {
          sessionStatus: () =>
            Effect.sync(() => ({
              activity: state.on ? ("running" as const) : ("idle" as const),
            })),
        },
      }),
    ],
    [
      "background work",
      (state) => ({
        over: {
          sessionStatus: () =>
            Effect.sync(() => ({
              activity: "idle" as const,
              background: state.on,
            })),
        },
      }),
    ],
    [
      "something that would end with its process",
      (state) => ({
        over: {
          sessionStatus: () =>
            Effect.sync(() => ({
              activity: "idle" as const,
              outstanding: state.on,
            })),
        },
      }),
    ],
    [
      "a harness that cannot say what it is doing",
      (state) => ({
        over: {
          sessionStatus: () =>
            Effect.suspend(() =>
              state.on
                ? Effect.fail(
                    new HarnessTransportError({
                      operation: "session.status",
                      status: undefined,
                      tag: undefined,
                      detail: "no answer",
                      cause: undefined,
                    }),
                  )
                : Effect.succeed({ activity: "idle" as const }),
            ),
        },
      }),
    ],
    [
      "something waiting on the operator",
      (state) => ({ holds: () => state.on }),
    ],
  ];
  for (const [what, make] of keeps)
    test(`${what} keeps it, and the time runs from when that is over`, async () => {
      const state = { on: true };
      const { over, holds } = make(state);
      const outcome = await withImporterSessions(
        { ...gatedHarness(freshRecorder(), {}), ...over },
        ({ sessions, plan }) =>
          Effect.gen(function* () {
            yield* opened(sessions, plan);
            yield* pass(2 * HOUR);
            const during = sessions.get(IMPORT) !== undefined;
            state.on = false;
            yield* pass(HOUR - 5 * MINUTE);
            const soon = sessions.get(IMPORT) !== undefined;
            yield* pass(10 * MINUTE);
            return {
              during,
              soon,
              after: sessions.get(IMPORT) !== undefined,
            };
          }),
        {
          idle: {
            afterMs: HOUR,
            ...(holds === undefined ? {} : { holds }),
          },
        },
      );
      expect(outcome.result).toEqual({
        during: true,
        soon: true,
        after: false,
      });
    });

  test("a message on its way into the harness keeps it, however long the harness takes", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const base = gatedHarness(freshRecorder(), {});
    const outcome = await withImporterSessions(
      {
        ...base,
        prompt: (sessionId, text, delivery) =>
          delivery?._tag === "steer"
            ? Effect.as(Deferred.await(gate), { delivered: true })
            : base.prompt(sessionId, text, delivery),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          const entry = yield* opened(sessions, plan);
          const sent = yield* Effect.forkChild(
            sessions.deliver(entry, "slowly", "queued"),
          );
          yield* pass(2 * HOUR);
          const during = sessions.get(IMPORT) !== undefined;
          yield* Deferred.succeed(gate, undefined);
          return { during, sent: (yield* Fiber.join(sent)).delivered };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({ during: true, sent: true });
  });

  test("a message that meets the close is not handed to the ending session, and the open that carries it waits for the close to finish", async () => {
    const recorder = freshRecorder();
    const base = gatedHarness(recorder, {});
    const ending = Effect.runSync(Deferred.make<void>());
    const gate = Effect.runSync(Deferred.make<void>());
    const outcome = await withImporterSessions(
      {
        ...base,
        endSession: (session) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(ending, undefined);
            yield* Deferred.await(gate);
            yield* base.endSession(session);
          }),
      },
      ({ sessions, plan }) =>
        Effect.gen(function* () {
          // The entry a sender took before the close began.
          const entry = yield* opened(sessions, plan);
          yield* pass(HOUR + 2 * MINUTE);
          yield* Deferred.await(ending);
          const refused = yield* Effect.flip(
            sessions.deliver(entry, "hello?", "queued"),
          );
          const reopening = yield* Effect.forkChild(opening(sessions, plan));
          yield* settled;
          const beside = recorder.created.length;
          yield* Deferred.succeed(gate, undefined);
          const reopened = yield* Fiber.join(reopening);
          return {
            refused:
              refused._tag === "HarnessTransportError" ? refused.tag : "",
            beside,
            reopened,
            created: recorder.created.length,
            why: sessions.departure(IMPORT),
          };
        }),
      { idle: { afterMs: HOUR } },
    );
    expect(outcome.result).toEqual({
      refused: SESSION_NOT_FOUND_TAG,
      beside: 1,
      reopened: "opened",
      created: 2,
      // Forgotten once its next session is up.
      why: undefined,
    });
    expect(recorder.prompts.map((each) => each.delivery)).toEqual([
      "open",
      "open",
    ]);
    expect(outcome.reasons).toEqual(["idle", "shutdown"]);
  });
});
