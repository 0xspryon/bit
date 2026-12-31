/**
 * The report review service against a scripted harness and a real target file (findings
 * loop F6b-1): the proof paths it refuses, the receipt and its replay, triage then review on
 * their own sessions, credentials and endpoints, returned then accepted, dismissed, the
 * notice to a worker that is not waiting against the verdict to one that is, three runs with
 * no verdict and the operator's decisions, a stage that cannot run, and what a stopped
 * server left: open runs, a report no check runs on, proofs not copied.
 */
import { sessionPermissions } from "@bit/prompts";
import type { SessionPermissions } from "@bit/prompts";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  Redacted,
} from "effect";

import { reportingProbe } from "../errors/fixtures/reportingProbe";
import { REPORT_VERDICT_HOLD_MS } from "@bit/contracts";
import { CATALOGUE } from "@bit/env";

import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import type { MessageEntry } from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import type { OperatorMcpServers } from "../harness/operatorMcp";
import { PI_DRIVER, type DriverKind } from "../harness/identity";
import { STUB_INSTANCE, stubHarness } from "../harness/stubHarness";
import { HarnessResolver } from "../harness/resolver";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, HUNT_FILE, fleetRootsAt } from "../persistence/fleet";
import { startRecorder } from "../errors/recorder";
import { initErrorReporting, reportingLogger } from "../errors/reporting";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  callerScopeOf,
  operatorScope,
  type AttemptCaller,
  type ObservationStore,
} from "../persistence/store";
import type { ReportSubmitInput } from "../persistence/reportStore";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import {
  checkProofPaths,
  copyFindingProofs,
  proofsCopyComplete,
  pickUpAtStart,
  removeLeftoverPartials,
  ReportReview,
  reportReviewLayer,
  STILL_REVIEWING_NEXT,
} from "./reportReview";
import type { VerdictAsked } from "./proxyLookup";
import { LoopSignals } from "./steering";
import { WorkerEndpoints } from "./supervisor";

const TARGET = "acme";
const GOAL = "goal_1";
const INTENT = "intent-f";

const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/* ── The proof paths ─────────────────────────────────────────────────────── */

describe("a report's proof paths are checked against the attempt's real folder", () => {
  const folderWith = () => {
    const root = scratch("bit-proofs-");
    const folder = join(root, "attempt");
    mkdirSync(join(folder, "proofs", "http"), { recursive: true });
    writeFileSync(join(folder, "proofs", "http", "185.txt"), "GET /x");
    writeFileSync(join(folder, "proofs", "shot.png"), "png");
    writeFileSync(join(root, "secret.txt"), "not a proof");
    writeFileSync(join(folder, "notes.md"), "outside proofs");
    symlinkSync(join(root, "secret.txt"), join(folder, "proofs", "escape.txt"));
    symlinkSync(root, join(folder, "proofs", "up"));
    symlinkSync(
      join(folder, "proofs", "shot.png"),
      join(folder, "proofs", "alias.png"),
    );
    return { root, folder };
  };
  const problemOf = (folder: string, paths: readonly string[]) => {
    const checked = checkProofPaths(folder, paths);
    return "problem" in checked ? checked.problem : undefined;
  };

  test("files inside proofs/ are taken, in order, once each; a link that stays inside is a file", () => {
    const { folder } = folderWith();
    const checked = checkProofPaths(folder, [
      "proofs/http/185.txt",
      "proofs/shot.png",
      "./proofs/shot.png",
      "proofs/alias.png",
    ]);
    if ("problem" in checked) throw new Error(checked.problem);
    expect(checked.files.map((file) => file.name)).toEqual([
      "http/185.txt",
      "shot.png",
      "alias.png",
    ]);
    expect(checkProofPaths(folder, [])).toEqual({ files: [] });
  });

  test("an absolute path, a '..', a path outside proofs/, a link out of it, a folder and a missing file are each refused, naming the path", () => {
    const { root, folder } = folderWith();
    expect(problemOf(folder, [join(folder, "proofs", "shot.png")])).toContain(
      "is absolute",
    );
    expect(problemOf(folder, ["proofs/../notes.md"])).toContain("'..'");
    expect(problemOf(folder, ["proofs/http/../../notes.md"])).toContain("'..'");
    expect(problemOf(folder, ["notes.md"])).toContain("is not inside proofs/");
    expect(problemOf(folder, ["proofs"])).toContain("is not inside proofs/");
    expect(problemOf(folder, ["proofs/escape.txt"])).toContain(
      "leads outside proofs/",
    );
    expect(problemOf(folder, ["proofs/up/secret.txt"])).toContain(
      "leads outside proofs/",
    );
    expect(problemOf(folder, ["proofs/http"])).toContain("is not a file");
    expect(problemOf(folder, ["proofs/none.txt"])).toContain("names no file");
    // A folder with no proofs/ at all: the worker is told to export first.
    expect(problemOf(root, ["proofs/x"])).toContain("there is no proofs/");
  });

  test("a proofs/ that is itself a link, or reached through one, is refused (F6b-1 review 1, L1)", () => {
    const root = scratch("bit-proofs-link-");
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "not the attempt's");
    // proofs/ is a link to a folder outside the attempt.
    const folder = join(root, "attempt");
    mkdirSync(folder, { recursive: true });
    symlinkSync(outside, join(folder, "proofs"));
    expect(problemOf(folder, ["proofs/secret.txt"])).toContain(
      "is a link to somewhere else",
    );
    // proofs/ is a link to a folder inside the attempt: still not a folder of its own.
    const second = join(root, "attempt-2");
    mkdirSync(join(second, "real"), { recursive: true });
    writeFileSync(join(second, "real", "a.txt"), "a");
    symlinkSync(join(second, "real"), join(second, "proofs"));
    expect(problemOf(second, ["proofs/a.txt"])).toContain(
      "is a link to somewhere else",
    );
    // An attempt folder reached through a link, with a real proofs/ in it, is fine.
    const third = join(root, "attempt-3");
    mkdirSync(join(third, "proofs"), { recursive: true });
    writeFileSync(join(third, "proofs", "a.txt"), "a");
    symlinkSync(third, join(root, "via-link"));
    const checked = checkProofPaths(join(root, "via-link"), ["proofs/a.txt"]);
    expect(
      "files" in checked ? checked.files.map((file) => file.name) : checked,
    ).toEqual(["a.txt"]);
  });
});

describe("an accepted report's proofs are copied into its finding's folder, crash-safe", () => {
  const snapshotWith = (files: Record<string, string>) => {
    const root = scratch("bit-copy-");
    const snapshot = join(root, "reports", "rpt_1");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(snapshot, "proofs", name)), { recursive: true });
      writeFileSync(join(snapshot, "proofs", name), text);
    }
    return {
      root,
      snapshot,
      proofsFolder: join(root, "findings", "F-1", "proofs"),
    };
  };
  const leftovers = (root: string) =>
    readdirSync(join(root, "findings", "F-1")).filter((name) =>
      name.startsWith("proofs.partial-"),
    );

  test("a partial copy a crash left is not the folder; a whole one stands; startup removes the partials", () => {
    const { root, snapshot, proofsFolder } = snapshotWith({
      "http/185.txt": "GET /x",
    });
    // A crash mid-copy left a partial folder beside where the proofs go.
    mkdirSync(`${proofsFolder}.partial-1-1`, { recursive: true });
    copyFindingProofs({
      snapshotFolder: snapshot,
      proofFiles: ["http/185.txt"],
      proofsFolder,
    });
    expect(readFileSync(join(proofsFolder, "http", "185.txt"), "utf8")).toBe(
      "GET /x",
    );
    // A second copy changes nothing: the whole copy that is there stands, the very file.
    const whole = statSync(join(proofsFolder, "http", "185.txt")).ino;
    copyFindingProofs({
      snapshotFolder: snapshot,
      proofFiles: ["http/185.txt"],
      proofsFolder,
    });
    expect(statSync(join(proofsFolder, "http", "185.txt")).ino).toBe(whole);
    // Only the crash's own partial is left; startup removes it, and nothing else.
    expect(leftovers(root)).toEqual(["proofs.partial-1-1"]);
    expect(removeLeftoverPartials(join(root, "findings"))).toBe(1);
    expect(leftovers(root)).toEqual([]);
    expect(existsSync(join(proofsFolder, "http", "185.txt"))).toBe(true);
    expect(removeLeftoverPartials(join(root, "nowhere"))).toBe(0);
  });

  test("startup sweeps the leftover partial copies before it restarts a check or copies a proof (F6b-2 review 2, L2 b)", async () => {
    const { root, proofsFolder, snapshot } = snapshotWith({ "a.txt": "x" });
    // A crash's leftover, and what this process's own copy leaves while it runs.
    mkdirSync(`${proofsFolder}.partial-1-1`, { recursive: true });
    const order: string[] = [];
    const seen: Record<string, readonly string[]> = {};
    const step = (name: string, run: () => number) =>
      Effect.sync(() => {
        order.push(name);
        seen[name] = leftovers(root);
        return run();
      });
    const picked = await Effect.runPromise(
      pickUpAtStart({
        closeRuns: step("close", () => 0),
        sweepPartials: step("sweep", () =>
          removeLeftoverPartials(join(root, "findings")),
        ),
        // A restarted review that accepts at once: its copy is under way, partial folder
        // and all, when the next step runs.
        restartChecks: step("restart", () => {
          mkdirSync(`${proofsFolder}.partial-2-2`, { recursive: true });
          return 1;
        }),
        copyProofs: step("copy", () => {
          copyFindingProofs({
            snapshotFolder: snapshot,
            proofFiles: ["a.txt"],
            proofsFolder,
          });
          return 1;
        }),
      }),
    );
    expect(order).toEqual(["close", "sweep", "restart", "copy"]);
    // Nothing of this process had a partial open when the sweep ran…
    expect(seen["sweep"]).toEqual(["proofs.partial-1-1"]);
    expect(seen["restart"]).toEqual([]);
    // …so the one a restarted check opened is still there after it: never swept.
    expect(leftovers(root)).toEqual(["proofs.partial-2-2"]);
    expect(picked).toEqual({
      stoppedRuns: 0,
      restarted: 1,
      proofsCopied: 1,
      partialCopiesRemoved: 1,
    });
  });

  test("an empty or partial proofs/ is not a finished copy: it is replaced (L2)", () => {
    const { snapshot, proofsFolder } = snapshotWith({
      "a.txt": "first",
      "b.txt": "second",
    });
    const input = {
      snapshotFolder: snapshot,
      proofFiles: ["a.txt", "b.txt"],
      proofsFolder,
    };
    // Empty.
    mkdirSync(proofsFolder, { recursive: true });
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(proofsCopyComplete(input)).toBe(true);
    expect(readFileSync(join(proofsFolder, "b.txt"), "utf8")).toBe("second");
    // One file short, and one cut short.
    writeFileSync(join(proofsFolder, "a.txt"), "fir");
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(readFileSync(join(proofsFolder, "a.txt"), "utf8")).toBe("first");
    renameSync(join(proofsFolder, "b.txt"), join(proofsFolder, "c.txt"));
    copyFindingProofs(input);
    expect(readFileSync(join(proofsFolder, "b.txt"), "utf8")).toBe("second");
    expect(existsSync(join(proofsFolder, "c.txt"))).toBe(false);
  });

  test("a complete copy means the same bytes and nothing more: a same-size file with other content, or an extra file, is replaced (F6b-2 review 1, L5)", () => {
    const { snapshot, proofsFolder } = snapshotWith({
      "a.txt": "first",
      "http/b.txt": "second",
    });
    const input = {
      snapshotFolder: snapshot,
      proofFiles: ["a.txt", "http/b.txt"],
      proofsFolder,
    };
    copyFindingProofs(input);
    expect(proofsCopyComplete(input)).toBe(true);
    // Same size, other content: not what was reviewed.
    writeFileSync(join(proofsFolder, "a.txt"), "FIRST");
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(readFileSync(join(proofsFolder, "a.txt"), "utf8")).toBe("first");
    // The same in a sub-folder, past the first chunk of a long file.
    const long = "x".repeat(200_000);
    writeFileSync(join(snapshot, "proofs", "http", "b.txt"), `${long}a`);
    copyFindingProofs(input);
    expect(proofsCopyComplete(input)).toBe(true);
    writeFileSync(join(proofsFolder, "http", "b.txt"), `${long}b`);
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(proofsCopyComplete(input)).toBe(true);
    // A file the report never listed: a planted "proof" beside the real ones.
    writeFileSync(join(proofsFolder, "planted.txt"), "not a proof");
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(existsSync(join(proofsFolder, "planted.txt"))).toBe(false);
    expect(proofsCopyComplete(input)).toBe(true);
    // An extra folder, even an empty one, and an extra file inside a listed folder.
    mkdirSync(join(proofsFolder, "more"));
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    writeFileSync(join(proofsFolder, "http", "c.txt"), "extra");
    expect(proofsCopyComplete(input)).toBe(false);
    copyFindingProofs(input);
    expect(readdirSync(join(proofsFolder, "http"))).toEqual(["b.txt"]);
    // A listed file swapped for a link to the same bytes is not a copy either.
    rmSync(join(proofsFolder, "a.txt"));
    symlinkSync(join(snapshot, "proofs", "a.txt"), join(proofsFolder, "a.txt"));
    expect(proofsCopyComplete(input)).toBe(false);
  });

  test("the crash-safe order: a copy that fails part-way leaves no proofs/ and no partial folder (L3)", () => {
    const { root, snapshot, proofsFolder } = snapshotWith({
      "a.txt": "first",
    });
    // The second file is gone from the snapshot: the copy fails after the first.
    expect(() =>
      copyFindingProofs({
        snapshotFolder: snapshot,
        proofFiles: ["a.txt", "gone.txt"],
        proofsFolder,
      }),
    ).toThrow();
    // Never a half-filled proofs/: the first file was written into the partial folder,
    // which the failure removed.
    expect(existsSync(proofsFolder)).toBe(false);
    expect(leftovers(root)).toEqual([]);
  });
});

/* ── The service ────────────────────────────────────────────────────────── */

/** What one scripted check does when it is sent its message. */
type Script =
  | {
      readonly _tag: "verdict";
      readonly verdict:
        "valid" | "dismissed" | "couldnt_check" | "accepted" | "returned";
      readonly reason: string;
      readonly cause?: string;
      /** How long before it calls the tool. */
      readonly after?: number;
    }
  | { readonly _tag: "silent" }
  | { readonly _tag: "hang" };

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
  readonly scripts?: Script[];
  readonly registered?: OperatorMcpServers;
  readonly holdMs?: number;
  readonly budgetMs?: number;
  /** What every checker session's messages hold (Follow-ups F, A): none by default. */
  readonly messages?: readonly MessageEntry[];
  /** The instance's harness driver (Follow-ups M, item 5): the stub's own by default. */
  readonly driver?: DriverKind;
  /**
   * A fleet an earlier world set up: this one is the next start of the same server, so
   * nothing is registered or seeded again (er, R1-L2).
   */
  readonly fleetRoot?: string;
  /** The harness refuses every checker session, or its one message (er fix 1, M3). */
  readonly refuse?: "open" | "prompt";
  /** Loggers installed beside the world's own, as `main.ts` installs the reporter's. */
  readonly loggers?: Layer.Layer<never>;
}) => {
  const root = scratch("bit-reports-");
  const fleetRoot = options?.fleetRoot ?? join(root, "fleet");
  const workspace = join(root, "work");
  const attemptFolder = join(workspace, "attempts", "att-1");
  mkdirSync(join(attemptFolder, "proofs"), { recursive: true });
  writeFileSync(join(attemptFolder, "proofs", "185.txt"), "GET /invoices/2");
  const scripts = [...(options?.scripts ?? [])];
  const recorder = {
    created: [] as {
      sessionId: string;
      title: string;
      permissions: SessionPermissions | undefined;
      readsOwnFolder: boolean | undefined;
      directory: string;
      files: string[];
    }[],
    registrations: [] as string[],
    prompts: [] as string[],
    ended: [] as string[],
  };
  const idle = new Map<string, Deferred.Deferred<void>>();
  const bearers = new Map<string, string>();
  const submit: {
    run?: (
      bearer: string,
      script: Extract<Script, { _tag: "verdict" }>,
    ) => Effect.Effect<void>;
  } = {};
  const harness = stubHarness({
    instance:
      options?.driver === undefined
        ? STUB_INSTANCE
        : { ...STUB_INSTANCE, driver: options.driver },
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
    operatorMcpServers: Effect.sync(
      () =>
        options?.registered ?? {
          _tag: "listed",
          names: ["proxy"],
          file: "/test/.claude.json",
        },
    ),
    createSession: (input) =>
      options?.refuse === "open"
        ? Effect.fail(refusedBy("session.create"))
        : Effect.sync(() => {
            const id = input.sessionId ?? "ses_none";
            const files: string[] = [];
            if (existsSync(join(input.directory, "report.md")))
              files.push("report.md");
            if (existsSync(join(input.directory, "proofs", "185.txt")))
              files.push("proofs/185.txt");
            recorder.created.push({
              sessionId: id,
              title: input.title,
              permissions: input.permissions,
              readsOwnFolder: input.readsOwnFolder,
              directory: input.directory,
              files,
            });
            idle.set(id, Deferred.makeUnsafe<void>());
            return { id };
          }),
    registerMcpServer: (sessionId, _name, config) =>
      Effect.sync(() => {
        bearers.set(
          sessionId,
          Redacted.value(
            config.headers.authorization ?? Redacted.make(""),
          ).replace(/^Bearer /u, ""),
        );
        recorder.registrations.push(config.url);
      }),
    prompt: (sessionId, text) =>
      Effect.gen(function* () {
        if (options?.refuse === "prompt")
          return yield* refusedBy("session.prompt");
        recorder.prompts.push(text);
        const next = scripts.shift() ?? { _tag: "silent" as const };
        const done = idle.get(sessionId);
        if (next._tag === "hang") return { delivered: true };
        const turnEnds =
          done === undefined ? Effect.void : Deferred.succeed(done, undefined);
        if (next._tag === "verdict" && submit.run !== undefined)
          yield* Effect.forkDetach(
            Effect.andThen(
              Effect.andThen(
                Effect.sleep(Duration.millis(next.after ?? 0)),
                submit.run(bearers.get(sessionId) ?? "", next),
              ),
              turnEnds,
            ),
          );
        else yield* turnEnds;
        return { delivered: true };
      }),
    waitForIdle: (sessionId) => {
      const done = idle.get(sessionId);
      return done === undefined ? Effect.void : Deferred.await(done);
    },
    endSession: (session) =>
      Effect.sync(() => {
        recorder.ended.push(session.id);
      }),
  });
  const fleet = FleetStore.layer(fleetRootsAt(fleetRoot));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const layer = reportReviewLayer({
    holdMs: options?.holdMs ?? 3_000,
    triageBudgetMs: options?.budgetMs ?? 3_000,
    reviewBudgetMs: options?.budgetMs ?? 3_000,
    lastWordsMs: 50,
  }).pipe(
    Layer.provideMerge(LoopSignals.layer),
    Layer.provideMerge(McpCredentials.layer),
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
  const raw = (statement: string, ...values: (string | number)[]) => {
    const db = new Database(join(fleetRoot, "targets", TARGET, HUNT_FILE));
    try {
      db.query(statement).run(...values);
    } finally {
      db.close();
    }
  };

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

  const ready = runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      const restart = options?.fleetRoot !== undefined;
      if (!restart)
        yield* registry.register({
          targetId: TARGET,
          name: "Acme",
          scopeNote: "the local fixture only",
          workspacePath: workspace,
        });
      yield* registry.migrateFleet();
      // A restart's world has its target from the first start, or none it can open.
      if (restart) return;
      yield* seedEveryTargetsTestAgents;
      const targets = yield* TargetStores;
      const credentials = yield* McpCredentials;
      const review = yield* ReportReview;
      // The scripted checker's `submit_verdict`, as either endpoint takes it.
      submit.run = (bearer, script) =>
        Effect.gen(function* () {
          const grant = yield* credentials.resolve(bearer);
          if (grant === undefined) return;
          if (grant._tag !== "triager" && grant._tag !== "reviewer") return;
          const reportId =
            grant._tag === "triager" ? grant.triageId : grant.reportId;
          yield* withTargetStore(targets, TARGET, (store) =>
            store.recordReportRunVerdict({
              runId: grant.runId,
              reportId,
              verdict: script.verdict,
              reason: script.reason,
              cause: script.cause ?? null,
            }),
          );
          yield* review.verdictGiven(grant.runId);
        }).pipe(Effect.orDie);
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
            question: "GET /invoices/{id} returns another account's invoice.",
            attemptId: "att-1",
            workerId: "worker-1",
            harnessInstanceId: STUB_INSTANCE.instanceId,
            providerId: "scripted",
            modelId: "model",
            modelOptions: null,
            harnessSessionId: "ses_att-1",
            chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
            folder: attemptFolder,
          });
        }),
      );
      raw(`UPDATE intents SET kind = 'finding' WHERE id = ?`, INTENT);
      raw(
        `INSERT INTO finding_intent_markers (intent_id, position, kind, text) VALUES (?, 0, 'present', ?)`,
        INTENT,
        "Alice's token reads Bob's invoice.",
      );
      yield* withTargetStore(targets, TARGET, (store) =>
        store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "op-obs",
            outcome: "positive",
            requests: [{ caidoId: "185", kind: "sent", identifies: "fixed" }],
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.orDie),
  );

  const report = (operationId: string, over: Partial<ReportSubmitInput> = {}) =>
    ({
      operationId,
      claim: "Alice's token reads Bob's invoice.",
      impact: "Any account reads every invoice.",
      limitations: "Only issued invoices were tried.",
      markerResults: [
        { marker: "P1", result: "observed", requestIds: ["185"] },
      ],
      citedRequests: ["185"],
      reportBody: "1. GET /invoices/2 with Alice's token (185): Bob's invoice.",
      proofPaths: ["proofs/185.txt"],
      ...over,
    }) satisfies ReportSubmitInput;

  const service = <A, E>(
    use: (review: ReportReview["Service"]) => Effect.Effect<A, E>,
  ) => runtime.runPromise(Effect.flatMap(ReportReview, use));
  const submitted = (input: ReportSubmitInput) =>
    service((review) => review.submit(caller, input));
  const awaited = (reportId: string) =>
    service((review) => review.awaitVerdict(caller, reportId));
  const stateOf = async (reportId: string) =>
    (await inStore((store) => store.report(reportId)))?.state;

  return {
    runtime,
    ready,
    recorder,
    bearers,
    inStore,
    raw,
    caller,
    workspace,
    fleetRoot,
    attemptFolder,
    report,
    service,
    submitted,
    awaited,
    stateOf,
  };
};

const eventually = async (
  holds: () => boolean | Promise<boolean>,
  ms = 5_000,
) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await holds()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return holds();
};

describe("a report check's session the harness refuses is reported (er fix 1, M3)", () => {
  for (const refuse of ["open", "prompt"] as const) {
    test(`refused at ${refuse}: each refusal one warning, tagged source: harness and the instance, with the refusal`, async () => {
      const probe = await reportingProbe();
      const each = world({ refuse, loggers: probe.layer });
      try {
        await each.ready;
        await each.submitted(each.report(`op-refused-${refuse}`));
        let events: readonly Record<string, unknown>[] = [];
        await eventually(async () => {
          events = await probe.events();
          return events.length > 0;
        });
        expect(events.length).toBeGreaterThan(0);
        for (const event of events) {
          expect(event["level"]).toBe("warning");
          expect(event["tags"]).toMatchObject({
            source: "harness",
            instance: STUB_INSTANCE.instanceId,
          });
          expect(JSON.stringify(event)).toContain(
            "the provider refused the key",
          );
        }
      } finally {
        await each.runtime.dispose();
        await probe.close();
      }
    });
  }
});

describe("a report's review, in the background of its receipt", () => {
  test("returned then accepted: a receipt at once and again for the same operation id; triage then review, each its own session, credential and endpoint; the reviewer's folder holds the report and its proofs; the finding's proofs are copied", async () => {
    const each = world({
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        {
          _tag: "verdict",
          verdict: "returned",
          reason: "Impact: no proof that every invoice is readable.",
          after: 100,
        },
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        { _tag: "verdict", verdict: "accepted", reason: "", after: 100 },
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      expect(receipt).toMatchObject({ state: "received", replayed: false });
      expect(receipt.reportId).toStartWith("rpt_");
      // The same operation id answers the same receipt, and copies nothing again.
      const again = await each.submitted(each.report("op-1"));
      expect(again).toMatchObject({
        reportId: receipt.reportId,
        replayed: true,
      });
      // Other content under it is a conflict.
      const conflict = await each.runtime.runPromise(
        Effect.flatMap(ReportReview, (review) =>
          Effect.flip(
            review.submit(
              each.caller,
              each.report("op-1", { claim: "Other." }),
            ),
          ),
        ),
      );
      expect(conflict).toMatchObject({ reason: "conflict" });

      const first = await each.awaited(receipt.reportId);
      expect(first).toMatchObject({
        answer: "returned",
        notes: "Impact: no proof that every invoice is readable.",
        count: 1,
      });
      expect(first.next).toContain("The reviewer returned it");
      expect(each.recorder.registrations).toEqual([
        "http://bit.test/triager/mcp",
        "http://bit.test/reviewer/mcp",
      ]);
      const [triage, reviewer] = each.recorder.created;
      expect(triage?.permissions).toEqual(sessionPermissions("triager"));
      expect(reviewer?.permissions).toEqual(
        sessionPermissions("report_reviewer"),
      );
      // Only the reviewer reads files, and only its folder's (Follow-ups H).
      expect(triage?.readsOwnFolder).toBeUndefined();
      expect(reviewer?.readsOwnFolder).toBe(true);
      expect(triage?.files).toEqual([]);
      expect(reviewer?.files).toEqual(["report.md", "proofs/185.txt"]);
      expect(each.recorder.prompts[0]).toContain('kind="triage-claim"');
      expect(each.recorder.prompts[0]).toContain(
        "- P1 (Alice's token reads Bob's invoice.): observed, shown by request 185",
      );
      expect(each.recorder.prompts[1]).toContain('kind="report-review"');
      // The waiting worker was answered: the verdict it was owed is delivered by its wait.
      expect(
        await each.inStore((store) => store.reportWakesOfGoal(GOAL)),
      ).toEqual([
        {
          reportId: receipt.reportId,
          verdict: "returned",
          deliveredTo: each.caller.attemptId,
          deliveredBy: "await",
        },
      ]);

      const second = await each.submitted(each.report("op-2"));
      expect(second.reportId).not.toBe(receipt.reportId);
      const accepted = await each.awaited(second.reportId);
      expect(accepted).toMatchObject({
        answer: "accepted",
        findingId: "F-1",
        count: null,
      });
      // The second review is told what the first returned.
      expect(each.recorder.prompts[3]).toContain(
        "Impact: no proof that every invoice is readable.",
      );
      // The finding's proofs, in the target's folder, marked copied.
      expect(
        readFileSync(
          join(each.workspace, "findings", "F-1", "proofs", "185.txt"),
          "utf8",
        ),
      ).toBe("GET /invoices/2");
      expect(
        await each.inStore((store) => store.findingsMissingProofs(TARGET)),
      ).toEqual([]);
      // Every check's session was ended.
      expect(each.recorder.ended).toHaveLength(4);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("dismissed: the triager's reason, counted; the reviewer never runs", async () => {
    const each = world({
      scripts: [
        {
          _tag: "verdict",
          verdict: "dismissed",
          reason: "185 answers 404 for Alice.",
          after: 100,
        },
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      const answer = await each.awaited(receipt.reportId);
      expect(answer).toMatchObject({
        answer: "dismissed",
        notes: "185 answers 404 for Alice.",
        count: 1,
      });
      expect(answer.next).toContain("dismissal 1 of 3");
      expect(each.recorder.registrations).toEqual([
        "http://bit.test/triager/mcp",
      ]);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("a verdict that lands while the worker is not waiting is owed, not pushed into its turn: the wake row is there with the settlement, and the wait that reads the verdict delivers it, once (F6c)", async () => {
    const each = world({
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        { _tag: "verdict", verdict: "accepted", reason: "" },
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      expect(
        await eventually(
          async () => (await each.stateOf(receipt.reportId)) === "accepted",
        ),
      ).toBe(true);
      // Owed from the moment the verdict is: to the attempt that submitted the report.
      const owed = await each.inStore((store) =>
        store.owedWakesOfIntent(INTENT),
      );
      expect(
        owed.map((wake) => [wake.reportId, wake.verdict, wake.attemptId]),
      ).toEqual([[receipt.reportId, "accepted", each.caller.attemptId]]);
      // The report holds the intent's worker until it has the verdict: decided, undelivered.
      expect(
        await each.inStore((store) => store.reportHoldingIntent(INTENT)),
      ).toEqual({
        reportId: receipt.reportId,
        state: "accepted",
        decided: true,
        withOperator: false,
      });
      const row = await each.inStore((store) => store.report(receipt.reportId));
      // Nothing was sent to the worker: it is not told yet.
      expect(row?.toldAt).toBeNull();
      const answer = await each.awaited(receipt.reportId);
      expect(answer.answer).toBe("accepted");
      expect(
        (await each.inStore((store) => store.report(receipt.reportId)))?.toldAt,
      ).toBeNumber();
      expect(
        await each.inStore((store) => store.owedWakesOfIntent(INTENT)),
      ).toEqual([]);
      expect(
        await each.inStore((store) => store.reportHoldingIntent(INTENT)),
      ).toBeUndefined();
      // A second read of the verdict delivers nothing again.
      await each.awaited(receipt.reportId);
      expect(
        (await each.inStore((store) => store.reportWakesOfGoal(GOAL))).map(
          (wake) => [wake.deliveredTo, wake.deliveredBy],
        ),
      ).toEqual([[each.caller.attemptId, "await"]]);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("a wait that runs out answers still_reviewing; the next one gets the verdict", async () => {
    const each = world({
      holdMs: 150,
      scripts: [
        {
          _tag: "verdict",
          verdict: "valid",
          reason: "185 shows it.",
          after: 400,
        },
        { _tag: "verdict", verdict: "accepted", reason: "" },
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      const early = await each.awaited(receipt.reportId);
      expect(early.answer).toBe("still_reviewing");
      expect(early.next).toContain("being triaged");
      // What it does now (F6c): end the turn, never the attempt.
      expect(early.next).toContain(STILL_REVIEWING_NEXT);
      expect(STILL_REVIEWING_NEXT).toContain(
        "End your turn now: stop, call no more tools, and do not call end_attempt",
      );
      expect(STILL_REVIEWING_NEXT).toContain(
        "wakes this same session with the verdict",
      );
      // Unshortened, the hold is five minutes — the contract's and the setting's default.
      expect(REPORT_VERDICT_HOLD_MS).toBe(300_000);
      expect(CATALOGUE.reportVerdictHoldMs.default).toBe(300_000);
      expect(
        await eventually(
          async () => (await each.stateOf(receipt.reportId)) === "accepted",
        ),
      ).toBe(true);
      expect((await each.awaited(receipt.reportId)).answer).toBe("accepted");
    } finally {
      await each.runtime.dispose();
    }
  });

  test("three review runs with no verdict fail the review; the operator's Re-run starts a fresh one; Return needs notes; Accept stores the finding", async () => {
    const each = world({
      budgetMs: 300,
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        { _tag: "silent" },
        { _tag: "hang" },
        { _tag: "silent" },
        { _tag: "silent" },
        { _tag: "silent" },
        { _tag: "silent" },
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      expect(
        await eventually(
          async () =>
            (await each.stateOf(receipt.reportId)) === "review_failed",
        ),
      ).toBe(true);
      const runs = await each.inStore((store) =>
        store.reportRuns(receipt.reportId),
      );
      expect(
        runs.map(
          (run) =>
            `${run.stage}:${String(run.number)}:${run.trigger}:${run.verdict ?? run.cause ?? ""}`,
        ),
      ).toEqual([
        "triage:1:submit:valid",
        "review:1:submit:failed",
        "review:2:retry:timed_out",
        "review:3:retry:failed",
      ]);
      const failed = await each.inStore((store) =>
        store.reviewFailedReports(TARGET),
      );
      expect(failed.map((view) => view.stage)).toEqual(["review"]);
      expect(failed[0]?.failure).toContain(
        "3 review runs ended without a verdict",
      );
      // A worker waiting on it is answered at once, never held (F6b-1 review 1, L4) —
      // and with F6c the answer is "no verdict yet, end your turn": the operator decides
      // it, the worker is parked, and the decision wakes it. It does not end its attempt.
      const askedAt = Date.now();
      const waiting = await each
        .awaited(receipt.reportId)
        .catch(() => undefined);
      expect(Date.now() - askedAt).toBeLessThan(1_000);
      expect(waiting?.answer).toBe("still_reviewing");
      expect(waiting?.next).toContain("so the operator decides it");
      expect(waiting?.next).toContain(STILL_REVIEWING_NEXT);
      expect(waiting?.next).not.toContain("report_with_operator");
      // A review that failed is no verdict: nothing is owed yet.
      expect(
        await each.inStore((store) => store.owedWakesOfIntent(INTENT)),
      ).toEqual([]);
      const views = await each.inStore((store) =>
        store.reviewFailedReports(TARGET),
      );
      // Three runs without a verdict: the card says they gave none (n2).
      expect(views[0]?.failureKind).toBe("no_verdict");
      expect(views[0]?.failedRuns.length).toBe(3);

      // Re-run: one fresh run, the operator's.
      await each.service((review) =>
        review.decide(TARGET, receipt.reportId, { action: "rerun" }),
      );
      expect(
        await eventually(
          async () =>
            (await each.stateOf(receipt.reportId)) === "review_failed",
        ),
      ).toBe(true);
      const after = await each.inStore((store) =>
        store.reportRuns(receipt.reportId),
      );
      expect(
        after.slice(4).map((run) => `${String(run.number)}:${run.trigger}`),
      ).toEqual(["4:operator", "5:retry", "6:retry"]);
      // Return without notes is refused; Accept stores the finding, the operator's.
      const refused = await each.runtime.runPromise(
        Effect.flatMap(ReportReview, (review) =>
          Effect.flip(
            review.decide(TARGET, receipt.reportId, { action: "return" }),
          ),
        ),
      );
      expect(refused).toMatchObject({ reason: "invalid" });
      const accepted = await each.service((review) =>
        review.decide(TARGET, receipt.reportId, { action: "accept" }),
      );
      expect(accepted).toMatchObject({ state: "accepted", findingId: "F-1" });
      expect(
        await eventually(() =>
          existsSync(
            join(each.workspace, "findings", "F-1", "proofs", "185.txt"),
          ),
        ),
      ).toBe(true);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("a failed review in YOLO mode is run once more by bit, says so, and is then found to have had its try (round yolo1)", async () => {
    const each = world({
      budgetMs: 300,
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        ...Array.from({ length: 6 }, () => ({ _tag: "silent" }) as const),
      ],
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      const failed = () =>
        eventually(
          async () =>
            (await each.stateOf(receipt.reportId)) === "review_failed",
        );
      expect(await failed()).toBe(true);
      const goalId = await each.inStore((store) =>
        Effect.map(store.reviewFailedReports(TARGET), (all) => all[0]?.goalId),
      );
      const tried = () =>
        each.inStore((store) =>
          Effect.map(store.failedReportsOfGoal(goalId ?? ""), (all) =>
            all.map((report) => [report.reportId, report.stage, report.tried]),
          ),
        );
      expect(await tried()).toEqual([[receipt.reportId, "review", false]]);
      expect(
        await each.service((review) =>
          review.tryOnceMore(TARGET, receipt.reportId),
        ),
      ).toBe(true);
      expect(await failed()).toBe(true);
      expect(await tried()).toEqual([[receipt.reportId, "review", true]]);
      const runs = await each.inStore((store) =>
        store.reportRuns(receipt.reportId),
      );
      expect(
        runs.slice(4).map((run) => `${String(run.number)}:${run.trigger}`),
      ).toEqual(["4:yolo"]);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("no proxy tool to read the cited requests with: no triager is started and the report waits for the operator at once", async () => {
    const each = world({
      holdMs: 20_000,
      registered: { _tag: "listed", names: [], file: "/test/.claude.json" },
    });
    try {
      await each.ready;
      const receipt = await each.submitted(each.report("op-1"));
      // A wait started at once is answered as soon as the review fails, never held for
      // the whole hold (F6b-1 review 1, L4): the worker's part is done.
      const askedAt = Date.now();
      const answer = await each.awaited(receipt.reportId);
      expect(Date.now() - askedAt).toBeLessThan(5_000);
      expect(answer.answer).toBe("still_reviewing");
      expect(answer.next).toContain(STILL_REVIEWING_NEXT);
      expect(
        await eventually(
          async () =>
            (await each.stateOf(receipt.reportId)) === "review_failed",
        ),
      ).toBe(true);
      expect(each.recorder.created).toEqual([]);
      const failed = await each.inStore((store) =>
        store.reviewFailedReports(TARGET),
      );
      expect(failed[0]).toMatchObject({
        stage: "triage",
        // It never ran: the card says it could not run, not that it gave no verdict (n2).
        failureKind: "could_not_run",
        failedRuns: [],
      });
      expect(failed[0]?.failure).toContain("then Re-run");
    } finally {
      await each.runtime.dispose();
    }
  });

  test("two submissions under one operation id from two fibers: one report, one snapshot folder (F6b-1 review 1, n3; the read-then-write race itself is not forced here)", async () => {
    const each = world({ scripts: [{ _tag: "hang" }] });
    try {
      await each.ready;
      // Both in one runtime, as two fibers. The store's reads do not yield between the
      // receipt read and the write, so the race n3 fixed is not forced here: this pins only
      // that one report and one snapshot come of it.
      const [first, second] = await each.service((review) =>
        Effect.all(
          [
            review.submit(each.caller, each.report("op-1")),
            Effect.yieldNow.pipe(
              Effect.andThen(review.submit(each.caller, each.report("op-1"))),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      expect(second.reportId).toBe(first.reportId);
      expect(
        [first.replayed, second.replayed].sort((a, b) => Number(a) - Number(b)),
      ).toEqual([false, true]);
      expect(
        readdirSync(join(each.fleetRoot, "targets", TARGET, "reports")),
      ).toEqual([first.reportId]);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("a proof path that leads out of proofs/ is refused and nothing is recorded", async () => {
    const each = world();
    try {
      await each.ready;
      writeFileSync(join(each.attemptFolder, "secret.txt"), "x");
      symlinkSync(
        join(each.attemptFolder, "secret.txt"),
        join(each.attemptFolder, "proofs", "link.txt"),
      );
      const refused = await each.runtime.runPromise(
        Effect.flatMap(ReportReview, (review) =>
          Effect.flip(
            review.submit(
              each.caller,
              each.report("op-1", { proofPaths: ["proofs/link.txt"] }),
            ),
          ),
        ),
      );
      expect(refused).toMatchObject({ reason: "invalid" });
      expect(String((refused as { detail?: string }).detail)).toContain(
        "leads outside proofs/",
      );
      expect(
        await each.inStore((store) => store.reportsOfIntent(INTENT)),
      ).toEqual([]);
      expect(each.recorder.created).toEqual([]);
    } finally {
      await each.runtime.dispose();
    }
  });
});

describe("what a stopped server left (F6b-1 recovery)", () => {
  /** A report written and its triage run opened, as a server that then stopped left it. */
  const leftRunning = async (each: ReturnType<typeof world>) => {
    const snapshot = join(
      each.fleetRoot,
      "targets",
      TARGET,
      "reports",
      "rpt_left",
    );
    mkdirSync(join(snapshot, "proofs"), { recursive: true });
    writeFileSync(join(snapshot, "proofs", "185.txt"), "GET /invoices/2");
    await each.inStore((store) =>
      Effect.gen(function* () {
        yield* store.beginReport(each.caller, each.report("op-left"), {
          reportId: "rpt_left",
          snapshotFolder: snapshot,
          proofFiles: ["185.txt"],
          harnessSessionId: "ses_att-1",
        });
        yield* store.startReportRun({
          runId: "rrun_left",
          reportId: "rpt_left",
          stage: "triage",
          trigger: "submit",
          definitionId: null,
          harnessSessionId: null,
          instanceId: null,
          driver: null,
          providerId: null,
          modelId: null,
          model: null,
          thinking: null,
        });
      }),
    );
  };

  test("a target that is not ready at start is skipped: no ERROR, nothing reported (er, R1-L2)", async () => {
    const first = world();
    await first.ready;
    await leftRunning(first);
    // The disk the target lived on is unplugged while the server is stopped.
    const directory = await first.runtime.runPromise(
      Effect.map(FleetStore, (fleet) => fleet.paths.targetDirectory(TARGET)),
    );
    await first.runtime.dispose();
    renameSync(directory, `${directory}.unplugged`);
    const each = world({ fleetRoot: first.fleetRoot });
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
        Effect.flatMap(ReportReview, (review) => review.begin).pipe(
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

  test("at start: its open run is closed and not counted, a fresh check runs, and it goes on to acceptance", async () => {
    const each = world({
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        { _tag: "verdict", verdict: "accepted", reason: "" },
      ],
    });
    try {
      await each.ready;
      await leftRunning(each);
      await each.service((review) => review.begin);
      expect(
        await eventually(
          async () => (await each.stateOf("rpt_left")) === "accepted",
        ),
      ).toBe(true);
      const runs = await each.inStore((store) => store.reportRuns("rpt_left"));
      expect(
        runs.map(
          (run) =>
            `${run.stage}:${String(run.number)}:${run.trigger}:${run.verdict ?? run.cause ?? ""}`,
        ),
      ).toEqual([
        "triage:1:submit:server_stopped",
        "triage:2:restart:valid",
        "review:1:submit:accepted",
      ]);
      expect(
        (await each.inStore((store) => store.report("rpt_left")))
          ?.stageFailures,
      ).toBe(0);
    } finally {
      await each.runtime.dispose();
    }
  });

  test("on a wait: a report a stage runs on and no check runs on here gets one", async () => {
    const each = world({
      scripts: [
        { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
        { _tag: "verdict", verdict: "accepted", reason: "" },
      ],
    });
    try {
      await each.ready;
      await leftRunning(each);
      await each.inStore((store) => store.closeOpenReportRuns(TARGET));
      const answer = await each.awaited("rpt_left");
      expect(answer.answer).toBe("accepted");
    } finally {
      await each.runtime.dispose();
    }
  });

  test("at start: an acceptance whose proofs a stop caught before they were copied has them copied and marked", async () => {
    const each = world();
    try {
      await each.ready;
      await leftRunning(each);
      await each.inStore((store) =>
        Effect.gen(function* () {
          yield* store.recordReportRunVerdict({
            runId: "rrun_left",
            reportId: "rpt_left",
            verdict: "valid",
            reason: "185 shows it.",
            cause: null,
          });
          yield* store.finishReportRun("rrun_left");
          yield* store.settleReportRun("rrun_left", () => "unused");
          yield* store.startReportRun({
            runId: "rrun_review",
            reportId: "rpt_left",
            stage: "review",
            trigger: "submit",
            definitionId: null,
            harnessSessionId: null,
            instanceId: null,
            driver: null,
            providerId: null,
            modelId: null,
            model: null,
            thinking: null,
          });
          yield* store.recordReportRunVerdict({
            runId: "rrun_review",
            reportId: "rpt_left",
            verdict: "accepted",
            reason: "",
            cause: null,
          });
          yield* store.finishReportRun("rrun_review");
          yield* store.settleReportRun("rrun_review", (id) =>
            join(each.workspace, "findings", id, "proofs"),
          );
        }),
      );
      // The stop came before the copy: a partial folder, nothing marked.
      const proofs = join(each.workspace, "findings", "F-1", "proofs");
      mkdirSync(`${proofs}.partial-9-9`, { recursive: true });
      expect(
        (
          await each.inStore((store) => store.findingsMissingProofs(TARGET))
        ).map((due) => due.findingId),
      ).toEqual(["F-1"]);
      await each.service((review) => review.begin);
      expect(readFileSync(join(proofs, "185.txt"), "utf8")).toBe(
        "GET /invoices/2",
      );
      expect(
        await each.inStore((store) => store.findingsMissingProofs(TARGET)),
      ).toEqual([]);
    } finally {
      await each.runtime.dispose();
    }
  });
});

describe("a report triager's proxy_unreachable when it never looked for the proxy's tools (Follow-ups F, A)", () => {
  const twice = async (
    each: ReturnType<typeof world>,
    asked: VerdictAsked = {
      verdict: "couldnt_check",
      cause: "proxy_unreachable",
    },
  ) => {
    const bearer = [...each.bearers.values()][0] ?? "";
    return each.runtime.runPromise(
      Effect.gen(function* () {
        const grant = yield* (yield* McpCredentials).resolve(bearer);
        if (grant === undefined || grant._tag !== "triager")
          throw new Error("no triager grant");
        const review = yield* ReportReview;
        return [
          yield* review.proxyNotLookedUp(grant.runId, asked),
          yield* review.proxyNotLookedUp(grant.runId, asked),
        ];
      }),
    );
  };

  test("the service reads the check's own session: one that called nothing but submit_verdict is refused once", async () => {
    const each = world({
      scripts: [{ _tag: "hang" }],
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
              tool: "mcp__bit-run__submit_verdict",
              input: "{}",
            },
          ],
        },
      ],
    });
    try {
      await each.ready;
      await each.submitted(each.report("op-1"));
      await eventually(() => each.bearers.size === 1);
      expect(await twice(each)).toEqual([true, false]);
    } finally {
      await each.runtime.dispose();
    }
  });

  interface Call {
    readonly tool: string;
    readonly input: string;
    readonly output?: string;
    readonly failed?: boolean;
  }

  /** A check whose session holds these calls, each answered as given. */
  const session = (...calls: readonly Call[]) =>
    world({ scripts: [{ _tag: "hang" }], messages: callMessages(calls) });

  /** These calls as a session's messages, each answered as given. */
  const callMessages = (calls: readonly Call[]): MessageEntry[] =>
    calls.flatMap((call, index) => [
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
    ]);

  const asks = async (each: ReturnType<typeof world>, asked?: VerdictAsked) => {
    try {
      await each.ready;
      await each.submitted(each.report("op-1"));
      await eventually(() => each.bearers.size === 1);
      return await twice(each, asked);
    } finally {
      await each.runtime.dispose();
    }
  };

  const valid: VerdictAsked = { verdict: "valid", cause: null };

  test("one that only ran its harness's tool search is refused a valid once, and not a proxy_unreachable (Follow-ups K)", async () => {
    const search = { tool: "tool_search", input: '{"query":"caido"}' };
    expect(await asks(session(search), valid)).toEqual([true, false]);
    expect(await asks(session(search))).toEqual([false, false]);
  });

  test("on Pi a search is no look for proxy_unreachable: the run is watched with its instance's driver (Follow-ups M, item 5)", async () => {
    const search = { tool: "tool_search", input: '{"query":"caido"}' };
    expect(
      await asks(
        world({
          scripts: [{ _tag: "hang" }],
          messages: callMessages([search]),
          driver: PI_DRIVER,
        }),
      ),
    ).toEqual([true, false]);
  });

  test("a valid sent with the cause proxy_unreachable from a session that only searched is refused once, as a valid (fuk R1-n1)", async () => {
    // reportStore would take this valid and drop its cause, so the guard is what stops it.
    expect(
      await asks(session({ tool: "tool_search", input: '{"query":"caido"}' }), {
        verdict: "valid",
        cause: "proxy_unreachable",
      }),
    ).toEqual([true, false]);
  });

  test("one that read the report's cited request through the proxy is not refused", async () => {
    // The report cites 185.
    expect(
      await asks(
        session({
          tool: "mcp__caido__caido_get_request",
          input: '{"ids":["185"]}',
        }),
        valid,
      ),
    ).toEqual([false, false]);
  });

  test("the report reviewer: one that read the cited request but not report.md is refused once, as is one that read report.md alone; one that read both is not (Follow-ups M, item 4)", async () => {
    const reviewer = async (
      calls: readonly Call[],
      verdict: "accepted" | "returned",
    ) => {
      // Triage answers valid; the review's session then hangs, holding its credential.
      const each = world({
        scripts: [
          { _tag: "verdict", verdict: "valid", reason: "185 shows it." },
          { _tag: "hang" },
        ],
        messages: callMessages(calls),
      });
      try {
        await each.ready;
        await each.submitted(each.report("op-1"));
        await eventually(() => each.bearers.size === 2);
        return await each.runtime.runPromise(
          Effect.gen(function* () {
            const credentials = yield* McpCredentials;
            for (const bearer of each.bearers.values()) {
              const grant = yield* credentials.resolve(bearer);
              if (grant?._tag !== "reviewer") continue;
              const review = yield* ReportReview;
              const asked: VerdictAsked = { verdict, cause: null };
              return [
                yield* review.proxyNotLookedUp(grant.runId, asked),
                yield* review.proxyNotLookedUp(grant.runId, asked),
              ];
            }
            throw new Error("no reviewer grant");
          }),
        );
      } finally {
        await each.runtime.dispose();
      }
    };
    const cited = {
      tool: "mcp__caido__caido_get_request",
      input: '{"ids":["185"]}',
    };
    const report = { tool: "Read", input: '{"file_path":"report.md"}' };
    expect(await reviewer([cited], "accepted")).toEqual([true, false]);
    expect(await reviewer([report], "returned")).toEqual([true, false]);
    expect(await reviewer([report, cited], "accepted")).toEqual([false, false]);
  });

  test("one that read only its own folder, or whose proxy read was denied, is refused a valid once (Follow-ups L, F-K2)", async () => {
    // Claude Code's Read of report.md and of a proof named for the request is no look:
    // neither is an MCP tool, and the proof's name does not carry 185 as a token.
    expect(
      await asks(
        session(
          { tool: "Read", input: '{"file_path":"report.md"}' },
          {
            tool: "Read",
            input: '{"file_path":"proofs/185.txt"}',
            output: "GET /invoices/2 (185)",
          },
        ),
        valid,
      ),
    ).toEqual([true, false]);
    expect(
      await asks(
        session({
          tool: "mcp__caido__caido_get_request",
          input: '{"ids":["185"]}',
          output: "Permission denied",
          failed: true,
        }),
        valid,
      ),
    ).toEqual([true, false]);
  });
});
