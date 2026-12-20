/**
 * Real-SQLite tests for the two-tier layout and the fleet migration runner.
 *
 * Every claim here is about files on disk, so none of it is checked against an in-memory
 * database: that a target's graph lives in its own file, that one target's connection
 * cannot read another's rows, that a target whose migration fails is marked unavailable
 * and refused by name while its neighbours are served, and that the sequence counter is
 * per file rather than shared.
 *
 * The partial-failure case is produced by breaking one target's file on purpose — a table
 * the chain is about to rebuild is replaced with one that cannot be — rather than by
 * stubbing the migrator. A policy proven against a stub migrator is a policy about the
 * stub.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  copyFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { Cause, Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { AWKWARD_TEXT } from "./fixtures";
import {
  CONTROL_FILE,
  FleetError,
  FleetStore,
  fleetPaths,
  isRoleDirectoryId,
  isTargetId,
  startupRefusal,
  targetStoreLayer,
  fleetRootsAt,
} from "./fleet";
import { ObservationStore, type AttemptCaller } from "./store";
import { DatabaseError, sqliteLayer } from "./sql";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newRoot = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-fleet-"));
  directories.push(directory);
  return directory;
};

type Fleet = FleetStore["Service"];

const withFleet = <A, E>(
  root: string,
  use: (fleet: Fleet) => Effect.Effect<A, E, FleetStore>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(FleetStore, use).pipe(
        Effect.provide(FleetStore.layer(fleetRootsAt(root))),
      ),
    ),
  );

/** One target's store through the registry at `root`: one layer, provided once. */
const targetLayerAt = (root: string, targetId: string) =>
  targetStoreLayer(targetId).pipe(
    Layer.provide(FleetStore.layer(fleetRootsAt(root))),
  );

/** Opens one target's store through the registry, as a consumer has to. */
const withTarget = <A, E>(
  root: string,
  targetId: string,
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(targetLayerAt(root, targetId)),
      ),
    ),
  );

const register = (fleet: Fleet, targetId: string) =>
  fleet.register({
    targetId,
    name: `Target ${targetId}`,
    scopeNote: `Only the local fixture is in scope; ${AWKWARD_TEXT}`,
  });

const callerFor = (targetId: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${targetId}/attempt-1`,
  targetId,
  intentId: `intent-${targetId}`,
  attemptId: `attempt-${targetId}`,
  harnessSessionId: "ses_abc",
  workerId: "worker-1",
  attemptFence: 0,
});

const seed = (store: ObservationStore["Service"], targetId: string) =>
  store.seedAttempt({
    targetId,
    goalId: `goal-${targetId}`,
    goal: "Determine whether authentication rate limits can be bypassed.",
    intentId: `intent-${targetId}`,
    question: "Probe the per-client limiter on POST /login.",
    attemptId: `attempt-${targetId}`,
    workerId: "worker-1",
    harnessInstanceId: "claude-code",
    providerId: "openai",
    modelId: "gpt-5.6-sol",
    modelOptions: null,
    harnessSessionId: null,
  });

describe("target ids", () => {
  test("only accept what is safe as a directory name", () => {
    for (const good of [
      "a",
      "fixture-local",
      "t1",
      "a_b-c",
      "0",
      "a".repeat(64),
    ])
      expect(isTargetId(good)).toBe(true);
    // Path traversal, absolute paths, the control file's own name, case variants that a
    // case-insensitive filesystem would fold together, and the empty string.
    for (const bad of [
      "",
      ".",
      "..",
      "../etc",
      "a/b",
      "a\\b",
      "/abs",
      "-leading",
      "_leading",
      "Fixture",
      "with space",
      "with.dot",
      "a".repeat(65),
      "control.sqlite",
    ])
      expect(isTargetId(bad)).toBe(false);
  });

  test("a path is never built from an unvalidated id", () => {
    const paths = fleetPaths(fleetRootsAt("/tmp/root"));
    expect(paths.huntFile("ok")).toBe("/tmp/root/targets/ok/hunt.sqlite");
    // Throws rather than returning a traversing path, because a caller that ignored a
    // typed refusal would otherwise get a working path outside the fleet.
    expect(() => paths.huntFile("../..")).toThrow();
    expect(() => paths.targetDirectory("a/b")).toThrow();
  });

  test("bit's skills sit beside the control file, outside every target", () => {
    expect(fleetPaths(fleetRootsAt("/tmp/root")).skillsDirectory).toBe(
      "/tmp/root/skills",
    );
  });
});

describe("the config folder and the target folders (release design §1)", () => {
  test("BIT_CONFIG_DIR=X with HUNT_ROOT=X/targets is exactly the one-root layout at X", () => {
    const paths = fleetPaths({ configDir: "/x", huntRoot: "/x/targets" });
    expect([
      paths.controlFile,
      paths.skillsDirectory,
      paths.huntFile("t"),
      paths.evidenceDirectory("t"),
      paths.targetDirectory("t"),
      paths.planningDirectory("t", "r"),
      paths.goalDirectory("t", "g"),
      paths.importDirectory("t", "i"),
    ]).toEqual([
      "/x/control.sqlite",
      "/x/skills",
      "/x/targets/t/hunt.sqlite",
      "/x/targets/t/evidence",
      "/x/targets/t",
      "/x/targets/t/planning/r",
      "/x/targets/t/goal/g",
      "/x/targets/t/import/i",
    ]);
    expect(fleetRootsAt("/x")).toEqual({
      configDir: "/x",
      huntRoot: "/x/targets",
    });
  });

  test("a HUNT_ROOT elsewhere holds the targets, and control data stays in the config folder", () => {
    const paths = fleetPaths({ configDir: "/x", huntRoot: "/y" });
    expect(paths.huntFile("t")).toBe("/y/t/hunt.sqlite");
    expect(paths.evidenceDirectory("t")).toBe("/y/t/evidence");
    expect(paths.controlFile).toBe("/x/control.sqlite");
    expect(paths.skillsDirectory).toBe("/x/skills");
  });

  test("a fleet on two folders writes each file where it belongs", async () => {
    const configDir = newRoot();
    const huntRoot = newRoot();
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) =>
          Effect.gen(function* () {
            yield* register(fleet, "alpha");
            yield* fleet.migrateFleet();
          }),
        ).pipe(Effect.provide(FleetStore.layer({ configDir, huntRoot }))),
      ),
    );
    expect(existsSync(join(huntRoot, "alpha", "hunt.sqlite"))).toBe(true);
    expect(readdirSync(huntRoot)).toEqual(["alpha"]);
    // Nothing but the control database (and its WAL files) in the config folder: no
    // `targets/`, no target's file.
    expect(
      readdirSync(configDir).filter((name) => !name.startsWith(CONTROL_FILE)),
    ).toEqual([]);
    expect(readdirSync(configDir)).toContain(CONTROL_FILE);
  });
});

describe("the registry", () => {
  test("registers a target, creates its directories, and refuses the id twice", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        const first = yield* register(fleet, "alpha");
        const again = yield* Effect.result(register(fleet, "alpha"));
        const bad = yield* Effect.result(register(fleet, "../escape"));
        return {
          first,
          again,
          bad,
          all: yield* fleet.targets(),
        };
      }),
    );

    expect(outcome.first.targetId).toBe("alpha");
    expect(outcome.all.map((row) => row.targetId)).toEqual(["alpha"]);
    expect(existsSync(join(root, "targets", "alpha"))).toBe(true);
    // Evidence has a home from the start, and it is not in SQLite.
    expect(existsSync(join(root, "targets", "alpha", "evidence"))).toBe(true);
    expect(existsSync(join(root, CONTROL_FILE))).toBe(true);

    // An id is a directory of somebody's recorded evidence. "Register" quietly meaning
    // "attach to the existing one" is how two engagements share a file.
    expect(outcome.again._tag).toBe("Failure");
    if (outcome.again._tag === "Failure") {
      expect((outcome.again.failure as FleetError).reason).toBe(
        "duplicate_target",
      );
    }
    expect(outcome.bad._tag).toBe("Failure");
    if (outcome.bad._tag === "Failure") {
      expect((outcome.bad.failure as FleetError).reason).toBe(
        "invalid_target_id",
      );
    }
  });

  test("survives a reopen, and settings round-trip", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* fleet.setSetting("worker.concurrency", "1");
        yield* fleet.setSetting("worker.concurrency", "1");
      }),
    );
    const after = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        return {
          target: yield* fleet.target("alpha"),
          missing: yield* fleet.target("beta"),
          setting: yield* fleet.setting("worker.concurrency"),
          absent: yield* fleet.setting("nothing.here"),
        };
      }),
    );
    expect(after.target?.name).toBe("Target alpha");
    expect(after.target?.scopeNote).toContain(AWKWARD_TEXT);
    expect(after.missing).toBeUndefined();
    // An upsert: writing the same key twice leaves one row with the later value.
    expect(after.setting).toBe("1");
    expect(after.absent).toBeUndefined();
  });

  test("records the folder an engagement is about, or none, and keeps it", async () => {
    const root = newRoot();
    const workspace = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* fleet.register({
          targetId: "alpha",
          name: "Target alpha",
          scopeNote: AWKWARD_TEXT,
          workspacePath: workspace,
        });
        // No folder: the shape `main.ts` registers a fixture target with.
        yield* register(fleet, "beta");
      }),
    );
    const after = await withFleet(root, (fleet) => fleet.targets());
    expect(after.map((row) => row.targetId)).toEqual(["alpha", "beta"]);
    expect(after[0]?.workspacePath).toBe(workspace);
    // `NULL`, not `""`: "no folder was recorded" has to be distinguishable from a
    // folder whose path is the empty string, which is not a path at all.
    expect(after[1]?.workspacePath).toBeUndefined();

    // Read straight out of the file, so the column really is in the schema rather than
    // only in the decoder: a `SELECT` of a column that does not exist is a SQL error,
    // and nothing above would have caught it if the decode had defaulted.
    const database = new Database(join(root, CONTROL_FILE), { readonly: true });
    try {
      const rows = database
        .query<{ id: string; workspace_path: string | null }, []>(
          "SELECT id, workspace_path FROM targets ORDER BY id",
        )
        .all();
      expect(rows).toEqual([
        { id: "alpha", workspace_path: workspace },
        { id: "beta", workspace_path: null },
      ]);
    } finally {
      database.close();
    }
  });

  test("archiving is idempotent and keeps the row", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* fleet.archive("alpha");
        const first = yield* fleet.target("alpha");
        yield* fleet.archive("alpha");
        const second = yield* fleet.target("alpha");
        return { first, second, swept: yield* fleet.migrateFleet() };
      }),
    );
    expect(outcome.first?.archivedAt).toBeDefined();
    // `COALESCE`, so a second archive does not move the timestamp.
    expect(outcome.second?.archivedAt).toBe(outcome.first?.archivedAt);
    // An archived target is skipped: its directory may legitimately have been deleted
    // with `rm -rf`, and migrating it would recreate an empty one.
    expect(outcome.swept).toEqual([]);
  });
});

describe("the fleet migration runner", () => {
  test("migrates every registered target into its own file", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "beta");
        const first = yield* fleet.migrateFleet();
        const again = yield* fleet.migrateFleet();
        return {
          first,
          again,
          states: yield* Effect.forEach(["alpha", "beta"], (id) =>
            fleet.schemaState(id),
          ),
        };
      }),
    );

    expect(outcome.first.map((row) => row.targetId)).toEqual(["alpha", "beta"]);
    expect(outcome.first.every((row) => row.state === "ready")).toBe(true);
    expect(outcome.first.every((row) => row.applied.length > 0)).toBe(true);
    // Separate files, so one sweep does not satisfy the other target.
    expect(existsSync(join(root, "targets", "alpha", "hunt.sqlite"))).toBe(
      true,
    );
    expect(existsSync(join(root, "targets", "beta", "hunt.sqlite"))).toBe(true);
    // A second sweep applies nothing: pending-only application holds per file.
    expect(outcome.again.every((row) => row.applied.length === 0)).toBe(true);
    expect(outcome.again.every((row) => row.detail === "already current")).toBe(
      true,
    );
    // `applied_through` is read from each file's own journal, not assumed.
    expect(
      outcome.states.every((state) => (state?.appliedThrough ?? 0) > 0),
    ).toBe(true);
    expect(outcome.states.map((state) => state?.state)).toEqual([
      "ready",
      "ready",
    ]);
  });

  test("a target that cannot migrate is unavailable, and its neighbours are served", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "broken");
        yield* register(fleet, "gamma");
      }),
    );

    // Break the middle target's file for real: `observations` is left as a table whose
    // columns `0002`'s rebuild cannot select, so the chain fails inside a real migration
    // body rather than in a stub.
    const sabotaged = join(root, "targets", "broken", "hunt.sqlite");
    const database = new Database(sabotaged, { create: true, strict: true });
    database.run(`CREATE TABLE observations (id TEXT PRIMARY KEY)`);
    database.close();

    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        const swept = yield* fleet.migrateFleet();
        return {
          swept,
          alpha: yield* Effect.result(fleet.huntFileFor("alpha")),
          broken: yield* Effect.result(fleet.huntFileFor("broken")),
          gamma: yield* Effect.result(fleet.huntFileFor("gamma")),
          unknown: yield* Effect.result(fleet.huntFileFor("delta")),
          state: yield* fleet.schemaState("broken"),
        };
      }),
    );

    // The sweep ran to the end: the failure did not stop target 3 from being migrated,
    // which is the whole of the recorded partial-failure policy.
    expect(outcome.swept.map((row) => [row.targetId, row.state])).toEqual([
      ["alpha", "ready"],
      ["broken", "unavailable"],
      ["gamma", "ready"],
    ]);
    expect(outcome.alpha._tag).toBe("Success");
    expect(outcome.gamma._tag).toBe("Success");
    // Marked unavailable is load-bearing: the target is refused by name, with the
    // migration failure quoted, rather than served as an empty graph.
    expect(outcome.broken._tag).toBe("Failure");
    if (outcome.broken._tag === "Failure") {
      const failure = outcome.broken.failure as FleetError;
      expect(failure.reason).toBe("target_unavailable");
      expect(failure.detail).toContain("did not migrate");
    }
    expect(outcome.state?.state).toBe("unavailable");
    expect(outcome.state?.detail.length).toBeGreaterThan(0);
    // An unregistered target is a different refusal from an unavailable one.
    expect(outcome.unknown._tag).toBe("Failure");
    if (outcome.unknown._tag === "Failure") {
      expect((outcome.unknown.failure as FleetError).reason).toBe(
        "unknown_target",
      );
    }
  });

  test("an unswept target is refused rather than migrated by whoever opens it", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        return yield* Effect.result(fleet.huntFileFor("alpha"));
      }),
    );
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const failure = outcome._tag === "Failure" ? outcome.failure : undefined;
      expect((failure as FleetError).reason).toBe("target_unavailable");
      expect((failure as FleetError).detail).toContain("has not been migrated");
    }
  });

  test("a target repaired by a later sweep becomes available again", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) => register(fleet, "broken"));
    const sabotaged = join(root, "targets", "broken", "hunt.sqlite");
    const database = new Database(sabotaged, { create: true, strict: true });
    database.run(`CREATE TABLE observations (id TEXT PRIMARY KEY)`);
    database.close();
    await withFleet(root, (fleet) => fleet.migrateFleet());

    // The repair, in the only form available: there is no `down`, so the file is
    // replaced — here by a fresh one from another target — and the next sweep migrates
    // it. Deleting it instead no longer works: a swept target whose database is gone is
    // refused, never given an empty one (Follow-ups T, A).
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "spare");
        yield* fleet.migrateTarget("spare");
      }),
    );
    copyFileSync(join(root, "targets", "spare", "hunt.sqlite"), sabotaged);

    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        const swept = yield* fleet.migrateFleet();
        return {
          swept,
          open: yield* Effect.result(fleet.huntFileFor("broken")),
        };
      }),
    );
    expect(outcome.swept[0]?.state).toBe("ready");
    expect(outcome.open._tag).toBe("Success");
  });
});

describe("a registered target missing from disk (Follow-ups T, A)", () => {
  /** Two swept targets, beta holding one observation. */
  const twoTargets = async (root: string) => {
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "beta");
        yield* fleet.migrateFleet();
      }),
    );
    await withTarget(root, "beta", (store) =>
      Effect.gen(function* () {
        yield* seed(store, "beta");
        yield* store.recordObservation(
          callerFor("beta"),
          observationInput("beta-1"),
        );
      }),
    );
  };

  const failureOf = (result: {
    readonly _tag: string;
    readonly failure?: unknown;
  }) =>
    result._tag === "Failure" ? (result.failure as FleetError) : undefined;

  test("a folder missing at start is unavailable with its path, nothing is created, and its neighbour is served", async () => {
    const root = newRoot();
    await twoTargets(root);
    const beta = join(root, "targets", "beta");
    const away = join(root, "beta-away");
    renameSync(beta, away);

    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        const swept = yield* fleet.migrateFleet();
        return {
          swept,
          state: yield* fleet.schemaState("beta"),
          alpha: yield* Effect.result(fleet.huntFileFor("alpha")),
          beta: yield* Effect.result(fleet.huntFileFor("beta")),
          goal: yield* Effect.result(
            fleet.ensureGoalDirectory("beta", "goal_1"),
          ),
          round: yield* Effect.result(
            fleet.ensurePlanningDirectory("beta", "rnd_1"),
          ),
        };
      }),
    );
    const store = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(ObservationStore, (each) =>
            each.observationsForIntent("intent-beta"),
          ).pipe(Effect.provide(targetLayerAt(root, "beta"))),
        ),
      ),
    );

    expect(outcome.swept.map((row) => [row.targetId, row.state])).toEqual([
      ["alpha", "ready"],
      ["beta", "unavailable"],
    ]);
    const swept = outcome.swept[1];
    expect(swept?.detail).toContain(`${beta} is not on disk`);
    expect(swept?.applied).toEqual([]);
    // The same row a failed migration leaves (L7), so it is refused by the same check.
    expect(outcome.state?.state).toBe("unavailable");
    expect(outcome.state?.detail).toContain(beta);
    expect(outcome.alpha._tag).toBe("Success");
    for (const refused of [outcome.beta, outcome.goal, outcome.round, store]) {
      expect(failureOf(refused)?.reason).toBe("target_unavailable");
      expect(failureOf(refused)?.detail).toContain(beta);
    }
    // Neither the sweep nor any lazy open made a folder or a database in its place.
    expect(existsSync(beta)).toBe(false);
    expect(readdirSync(join(root, "targets"))).toEqual(["alpha"]);
  });

  test("once the folder is back, the next start serves it with its data intact", async () => {
    const root = newRoot();
    await twoTargets(root);
    const beta = join(root, "targets", "beta");
    const away = join(root, "beta-away");
    renameSync(beta, away);
    await withFleet(root, (fleet) => fleet.migrateFleet());
    renameSync(away, beta);

    const swept = await withFleet(root, (fleet) => fleet.migrateFleet());
    expect(swept.map((row) => [row.targetId, row.state])).toEqual([
      ["alpha", "ready"],
      ["beta", "ready"],
    ]);
    const rows = await withTarget(root, "beta", (store) =>
      store.observationsForIntent("intent-beta"),
    );
    expect(rows).toHaveLength(1);
  });

  test("a swept target whose folder holds no database is not given an empty one", async () => {
    const root = newRoot();
    await twoTargets(root);
    const file = join(root, "targets", "beta", "hunt.sqlite");
    renameSync(file, join(root, "beta-hunt.sqlite"));

    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        const swept = yield* fleet.migrateFleet();
        return { swept, open: yield* Effect.result(fleet.huntFileFor("beta")) };
      }),
    );
    expect(outcome.swept[1]?.state).toBe("unavailable");
    expect(outcome.swept[1]?.detail).toContain(`${file} is not there`);
    expect(failureOf(outcome.open)?.reason).toBe("target_unavailable");
    expect(existsSync(file)).toBe(false);
  });

  test("a folder that goes away while bit runs is refused by the next open, not recreated", async () => {
    const root = newRoot();
    await twoTargets(root);
    const beta = join(root, "targets", "beta");
    const file = join(beta, "hunt.sqlite");

    // The sweep said ready; then the database alone goes, then the whole folder.
    renameSync(file, join(root, "beta-hunt.sqlite"));
    const noFile = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(ObservationStore, (each) =>
            each.observationsForIntent("intent-beta"),
          ).pipe(Effect.provide(targetLayerAt(root, "beta"))),
        ),
      ),
    );
    expect(failureOf(noFile)?.reason).toBe("target_unavailable");
    expect(failureOf(noFile)?.detail).toContain(`${file} is not there`);
    expect(existsSync(file)).toBe(false);

    renameSync(beta, join(root, "beta-away"));
    const noFolder = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        return {
          open: yield* Effect.result(fleet.huntFileFor("beta")),
          goal: yield* Effect.result(
            fleet.ensureGoalDirectory("beta", "goal_1"),
          ),
          importing: yield* Effect.result(
            fleet.ensureImportDirectory("beta", "imp_1"),
          ),
        };
      }),
    );
    for (const refused of [noFolder.open, noFolder.goal, noFolder.importing]) {
      expect(failureOf(refused)?.reason).toBe("target_unavailable");
      expect(failureOf(refused)?.detail).toContain(`${beta} is not on disk`);
    }
    expect(existsSync(beta)).toBe(false);
  });

  test("the create flow still makes a new target's first database", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "fresh");
        return yield* fleet.migrateTarget("fresh");
      }),
    );
    expect(outcome.state).toBe("ready");
    expect(existsSync(join(root, "targets", "fresh", "hunt.sqlite"))).toBe(
      true,
    );
  });
});

describe("a data folder another build of bit wrote (goal port P1 review, L3)", () => {
  /** Every file of the control database, as bytes: the file and whatever WAL is beside it. */
  const controlBytes = (root: string) =>
    readdirSync(root)
      .filter((name) => name.startsWith(CONTROL_FILE))
      .sort()
      .map((name) => [name, readFileSync(join(root, name)).toString("base64")]);

  test("is refused by the target file that says so, before its control file is opened", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "beta");
        yield* fleet.migrateFleet();
      }),
    );
    // Rewrite beta's journal the way a goal-loop folder's reads: its `0004` onwards are
    // goal-loop's. The control chain is the same on both lines, so control.sqlite alone
    // cannot tell the builds apart.
    const hunt = join(root, "targets", "beta", "hunt.sqlite");
    const database = new Database(hunt, { strict: true });
    database.run(`DELETE FROM effect_sql_migrations WHERE migration_id >= 4`);
    database.run(
      `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'goal_loop_goals'), (13, 'critical_action_claims')`,
    );
    database.close();
    const before = controlBytes(root);
    expect(before.length).toBeGreaterThan(0);

    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(FleetStore, (fleet) => fleet.targets()).pipe(
            Effect.provide(FleetStore.layer(fleetRootsAt(root))),
          ),
        ),
      ),
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as DatabaseError).reason).toContain(
        `${root}/targets holds data another build of bit wrote`,
      );
      expect((error as DatabaseError).reason).toContain(hunt);
      expect((error as DatabaseError).reason).toContain(
        "0004_goal_loop_goals (and 1 more)",
      );
      expect((error as DatabaseError).reason).toContain("fresh data folder");
    }
    // Not a byte of the control database changed: it was never opened.
    expect(controlBytes(root)).toEqual(before);
  });

  test("the boot exits with its one sentence rather than a crash dump (goal port P2 review)", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* fleet.migrateFleet();
      }),
    );
    const hunt = join(root, "targets", "alpha", "hunt.sqlite");
    const database = new Database(hunt, { strict: true });
    // An id no migration of this build will reach soon: 40 was "far ahead" until 0040 was
    // written (surface tree ST3a), and the insert then met the row this build had made.
    database.run(
      `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9000, 'goal_loop_far_ahead')`,
    );
    database.close();

    // Built the way the entrypoint builds it: the fleet as a layer, the boot as an exit.
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) => fleet.targets()).pipe(
          Effect.provide(FleetStore.layer(fleetRootsAt(root))),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const sentence = startupRefusal(exit.cause);
      expect(sentence).toBeDefined();
      expect(sentence).toStartWith(
        `${root}/targets holds data another build of bit wrote`,
      );
      expect(sentence).toContain("9000_goal_loop_far_ahead");
      expect(sentence).toEndWith("start this server on a fresh data folder");
      expect(sentence).not.toContain("\n");
    }
  });

  test("any other boot failure is not taken for a refusal", () => {
    expect(
      startupRefusal(
        Cause.fail(
          new DatabaseError({
            operation: "open",
            reason: "could not create the folder /nope",
            cause: new Error("EACCES"),
          }),
        ),
      ),
    ).toBeUndefined();
    expect(startupRefusal(Cause.die(new Error("boom")))).toBeUndefined();
  });

  test("a folder of this build's targets opens as before", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* fleet.migrateFleet();
      }),
    );
    const targets = await withFleet(root, (fleet) => fleet.targets());
    expect(targets.map((row) => row.targetId)).toEqual(["alpha"]);
  });
});

describe("per-target isolation", () => {
  test("two targets keep their own rows, and their own sequence counters", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "beta");
        yield* fleet.migrateFleet();
      }),
    );

    const alpha = await withTarget(root, "alpha", (store) =>
      Effect.gen(function* () {
        yield* seed(store, "alpha");
        const first = yield* store.recordObservation(
          callerFor("alpha"),
          observationInput("alpha-1"),
        );
        const second = yield* store.recordObservation(
          callerFor("alpha"),
          observationInput("alpha-2"),
        );
        return { first, second, sequence: yield* store.currentSequence };
      }),
    );

    const beta = await withTarget(root, "beta", (store) =>
      Effect.gen(function* () {
        yield* seed(store, "beta");
        const only = yield* store.recordObservation(
          callerFor("beta"),
          observationInput("beta-1"),
        );
        return {
          only,
          sequence: yield* store.currentSequence,
          // Target alpha's intent is not reachable from this connection at all.
          alphaIntent: yield* store.loadIntent("intent-alpha"),
          alphaObservations: yield* store.observationsForIntent("intent-alpha"),
          events: yield* store.eventsAfter(),
        };
      }),
    );

    // Each file counts from 1. Writing twice in alpha did not move beta's counter, which
    // is the coupling §22 flagged and the file split removes.
    expect([alpha.first.sequence, alpha.second.sequence]).toEqual([1, 2]);
    expect(alpha.sequence).toBe(2);
    expect(beta.only.sequence).toBe(1);
    expect(beta.sequence).toBe(1);
    // Two files, so ids collide across targets and that is correct: an observation id is
    // unique within the target it belongs to, which is the file it lives in.
    expect(beta.only.observationId).toBe("obs_000001_attempt-beta");
    expect(alpha.first.observationId).toBe("obs_000001_attempt-alpha");

    // Not "a WHERE clause filtered it out": there is no row to filter.
    expect(beta.alphaIntent).toBeUndefined();
    expect(beta.alphaObservations).toEqual([]);
    // Two events in beta's file, both beta's: its attempt starting and its one
    // observation. Nothing alpha wrote is reachable from this connection.
    expect(beta.events.map((event) => event.targetId)).toEqual([
      "beta",
      "beta",
    ]);
    expect(beta.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "observation.recorded",
    ]);

    // And alpha still holds exactly its own two, read back after beta's writes.
    const alphaAgain = await withTarget(root, "alpha", (store) =>
      store.observationsForIntent("intent-alpha"),
    );
    expect(alphaAgain.map((row) => row.observationId)).toEqual([
      "obs_000001_attempt-alpha",
      "obs_000002_attempt-alpha",
    ]);
  });

  test("deleting a target's directory leaves the other target intact", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* register(fleet, "beta");
        yield* fleet.migrateFleet();
      }),
    );
    await withTarget(root, "beta", (store) =>
      Effect.gen(function* () {
        yield* seed(store, "beta");
        yield* store.recordObservation(
          callerFor("beta"),
          observationInput("beta-1"),
        );
      }),
    );
    await withTarget(root, "alpha", (store) => seed(store, "alpha"));

    // §3's provable deletion, performed.
    rmSync(join(root, "targets", "alpha"), { recursive: true, force: true });
    expect(existsSync(join(root, "targets", "alpha"))).toBe(false);

    const beta = await withTarget(root, "beta", (store) =>
      store.observationsForIntent("intent-beta"),
    );
    expect(beta).toHaveLength(1);
  });

  test("the control database holds no graph table", async () => {
    const root = newRoot();
    await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        yield* fleet.migrateFleet();
      }),
    );
    const tables = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.map(
            sql<{
              name: string;
            }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
            (rows) => rows.map((row) => row.name),
          ),
        ).pipe(Effect.provide(sqliteLayer(join(root, CONTROL_FILE)))),
      ),
    );
    expect(tables).toEqual([
      "browser_sessions",
      "effect_sql_migrations",
      "settings",
      "target_schema_state",
      "targets",
    ]);
    // The two chains are separate and must never meet: no graph, no events, no outbox.
    for (const absent of [
      "observations",
      "events",
      "outbox",
      "attempts",
      "intents",
    ])
      expect(tables).not.toContain(absent);
  });
});

/** A minimal case-based observation, enough to exercise a write. */
const observationInput = (operationId: string) => ({
  operationId,
  testedClaim: "Header rotation evades the per-client limit on POST /login.",
  outcome: "positive" as const,
  resultLine: "Request 11 under a rotated header got 401, not 429.",
  setup: "Local rate-limit fixture, counters reset before the run.",
  cases: [
    {
      id: "case-1",
      purpose: "Establish the threshold under one identity.",
      actors: [
        {
          id: "fixed",
          account: "alice",
          role: "end-user",
          clientIdentity: "X-Client-Id held at 'fixed-a'",
        },
      ],
      relationships: [],
      actions: [
        {
          actorId: "fixed",
          endpoint: "http://127.0.0.1:9/login",
          method: "POST",
          description: "Sequential wrong-password logins until the refusal.",
          requestCount: 11,
          observedBehavior: "1-10 returned 401; 11 returned 429.",
          evidenceRefs: [],
        },
      ],
      configuration: "per-client limit 10",
      windowStart: 1_000,
      windowEnd: 2_000,
      testBounds: "11 requests, one identity",
      limitations: [],
    },
  ] as const,
  interpretation: "The limiter keys on the header value.",
  limitations: ["A request header is not a network address."],
  untestedDimensions: ["The per-account limit was never approached."],
  addressesDimensions: [],
});

describe("role directories", () => {
  /** Every path a target owns, as resolved absolute paths. */
  const everyPath = (
    paths: ReturnType<typeof fleetPaths>,
    targetId: string,
    workspace: string,
  ) => ({
    hunt: resolve(paths.huntFile(targetId)),
    evidence: resolve(paths.evidenceDirectory(targetId)),
    planning: resolve(paths.planningDirectory(targetId, "rnd_1")),
    goal: resolve(paths.goalDirectory(targetId, "goal_1")),
    workspace: resolve(workspace),
  });

  const inside = (parent: string, child: string) => {
    const relation = relative(parent, child);
    return (
      relation !== "" && relation !== ".." && !relation.startsWith(`..${sep}`)
    );
  };

  test("the planning, goal, evidence, hunt and workspace paths are all distinct", () => {
    const paths = fleetPaths(fleetRootsAt("/tmp/root"));
    const one = Object.values(everyPath(paths, "alpha", "/tmp/ws/alpha"));
    const two = Object.values(everyPath(paths, "beta", "/tmp/ws/beta"));
    expect(new Set(one).size).toBe(one.length);
    // Across targets too: no path of alpha's is any path of beta's.
    expect(new Set([...one, ...two]).size).toBe(one.length + two.length);

    const alpha = everyPath(paths, "alpha", "/tmp/ws/alpha");
    // And neither role directory is nested in the other's or in evidence, which Spike B
    // never tested: only siblings were compared with a shared directory.
    expect(inside(alpha.evidence, alpha.planning)).toBe(false);
    expect(inside(alpha.evidence, alpha.goal)).toBe(false);
    expect(inside(alpha.planning, alpha.goal)).toBe(false);
    expect(inside(alpha.goal, alpha.planning)).toBe(false);
    expect(paths.planningDirectory("alpha", "x")).toBe(
      "/tmp/root/targets/alpha/planning/x",
    );
    expect(paths.goalDirectory("alpha", "x")).toBe(
      "/tmp/root/targets/alpha/goal/x",
    );
    // The same id as a round and as a goal is two directories, not one.
    expect(paths.planningDirectory("alpha", "same")).not.toBe(
      paths.goalDirectory("alpha", "same"),
    );
  });

  test("two round ids give two directories, and one round id gives one", () => {
    const paths = fleetPaths(fleetRootsAt("/tmp/root"));
    expect(paths.planningDirectory("alpha", "rnd_a")).not.toBe(
      paths.planningDirectory("alpha", "rnd_b"),
    );
    expect(paths.planningDirectory("alpha", "rnd_a")).toBe(
      paths.planningDirectory("alpha", "rnd_a"),
    );
    expect(paths.goalDirectory("alpha", "goal_a")).not.toBe(
      paths.goalDirectory("alpha", "goal_b"),
    );
  });

  test("a path built for one target never resolves inside another's tree", () => {
    const paths = fleetPaths(fleetRootsAt("/tmp/root"));
    const tree = (targetId: string) => resolve(paths.targetDirectory(targetId));
    // A target id that is a prefix of the other's is the case a string prefix test gets
    // wrong; the resolved relation does not.
    for (const [a, b] of [
      ["alpha", "beta"],
      ["alpha", "alpha-2"],
      ["alpha-2", "alpha"],
    ] as const) {
      for (const built of [
        resolve(paths.planningDirectory(a, "rnd_1")),
        resolve(paths.goalDirectory(a, "goal_1")),
        resolve(paths.evidenceDirectory(a)),
      ]) {
        expect(inside(tree(b), built)).toBe(false);
        expect(inside(tree(a), built)).toBe(true);
      }
    }
    // The ids a role directory is built from cannot climb out of their parent either.
    for (const bad of [
      "..",
      ".",
      "../beta",
      "a/b",
      "a\\b",
      "",
      " ",
      "-x",
      ".hidden",
      "x".repeat(65),
    ]) {
      expect(isRoleDirectoryId(bad)).toBe(false);
      expect(() => paths.planningDirectory("alpha", bad)).toThrow();
      expect(() => paths.goalDirectory("alpha", bad)).toThrow();
    }
    expect(() => paths.planningDirectory("../beta", "rnd_1")).toThrow();
    expect(() => paths.goalDirectory("../beta", "goal_1")).toThrow();
    // Minted ids are mixed-case base62 and have to be accepted.
    expect(isRoleDirectoryId("goal_0192a3Fb4C5d6E7f8G9h0I1j2K")).toBe(true);
  });

  test("creation is on demand and idempotent, and keeps what the first made", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        const planning = fleet.paths.planningDirectory("alpha", "rnd_1");
        const goal = fleet.paths.goalDirectory("alpha", "goal_1");
        const before = {
          planning: existsSync(planning),
          goal: existsSync(goal),
        };

        const first = yield* fleet.ensurePlanningDirectory("alpha", "rnd_1");
        writeFileSync(join(first.unsafePath(), "left-by-the-first"), "kept");
        const again = yield* fleet.ensurePlanningDirectory("alpha", "rnd_1");
        const other = yield* fleet.ensurePlanningDirectory("alpha", "rnd_2");
        const goalFirst = yield* fleet.ensureGoalDirectory("alpha", "goal_1");
        const goalAgain = yield* fleet.ensureGoalDirectory("alpha", "goal_1");
        return {
          before,
          first,
          again,
          other,
          goalFirst,
          goalAgain,
          planning,
          goal,
        };
      }),
    );

    // Not made by registering: on demand means the first request makes it.
    expect(outcome.before).toEqual({ planning: false, goal: false });
    expect(outcome.first.unsafePath()).toBe(outcome.planning);
    expect(outcome.again.unsafePath()).toBe(outcome.first.unsafePath());
    expect(outcome.other.unsafePath()).not.toBe(outcome.first.unsafePath());
    expect(outcome.goalFirst.unsafePath()).toBe(outcome.goal);
    expect(outcome.goalAgain.unsafePath()).toBe(outcome.goalFirst.unsafePath());
    expect(
      existsSync(join(outcome.first.unsafePath(), "left-by-the-first")),
    ).toBe(true);

    // The unchecked directory is not a path. Handing it to anything that wants a string
    // (a session's `directory`, say) is a compile error, which `tsc` checks here.
    // @ts-expect-error an UncheckedRoleDirectory is not assignable to string
    const asString: string = outcome.first;
    expect(typeof asString).toBe("object");
    expect(
      readdirSync(join(root, "targets", "alpha", "planning")).sort(),
    ).toEqual(["rnd_1", "rnd_2"]);
    expect(readdirSync(join(root, "targets", "alpha", "goal"))).toEqual([
      "goal_1",
    ]);
  });

  test("an unregistered target or an unusable id is refused, and nothing is created", async () => {
    const root = newRoot();
    const outcome = await withFleet(root, (fleet) =>
      Effect.gen(function* () {
        yield* register(fleet, "alpha");
        return {
          unknown: yield* Effect.result(
            fleet.ensurePlanningDirectory("ghost", "rnd_1"),
          ),
          badTarget: yield* Effect.result(
            fleet.ensureGoalDirectory("../alpha", "goal_1"),
          ),
          badRound: yield* Effect.result(
            fleet.ensurePlanningDirectory("alpha", "../../evidence"),
          ),
          badGoal: yield* Effect.result(
            fleet.ensureGoalDirectory("alpha", "a/b"),
          ),
        };
      }),
    );
    const reason = (result: (typeof outcome)[keyof typeof outcome]) =>
      result._tag === "Failure" ? (result.failure as FleetError).reason : "ok";
    expect(reason(outcome.unknown)).toBe("unknown_target");
    expect(reason(outcome.badTarget)).toBe("invalid_target_id");
    expect(reason(outcome.badRound)).toBe("invalid_role_id");
    expect(reason(outcome.badGoal)).toBe("invalid_role_id");
    expect(existsSync(join(root, "targets", "ghost"))).toBe(false);
    expect(existsSync(join(root, "targets", "alpha", "planning"))).toBe(false);
    expect(existsSync(join(root, "targets", "alpha", "goal"))).toBe(false);
  });
});
