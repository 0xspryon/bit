/**
 * Backups and restore (release design §4), on real SQLite files in temp folders: a backup
 * is a file a restore can open, and every refusal leaves the databases as they were.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { Cause, Effect } from "effect";
import { SqliteMigrator } from "@effect/sql-sqlite-bun";

import {
  BACKUPS_DIRECTORY,
  BackupError,
  MANIFEST_FILE,
  VERSION_FILE,
  changedSinceBackup,
  ensureUpgradeBackup,
  listBackups,
  migrationDue,
  pruneBackups,
  readBackup,
  restoreBackup,
  takeBackup,
  withRestoreAdvice,
  writeRunVersion,
  type BackupManifest,
} from "./backups";
import {
  FleetStore,
  finalStartupFailure,
  fleetRootsAt,
  type FleetRoots,
} from "./fleet";
import { MIGRATIONS, runMigrations } from "./migrations";
import { DatabaseError, sqliteLayer } from "./sql";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newRoots = (): FleetRoots => {
  const directory = mkdtempSync(join(tmpdir(), "bit-backups-"));
  directories.push(directory);
  return fleetRootsAt(directory);
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect);

const failure = async <A>(
  effect: Effect.Effect<A, BackupError>,
): Promise<BackupError> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag === "Success")
    throw new Error("succeeded, but should not have");
  return result.failure;
};

/** A current fleet with the named targets registered and migrated. */
const makeFleet = async (roots: FleetRoots, targets: readonly string[]) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fleet = yield* FleetStore;
        for (const targetId of targets) {
          yield* fleet.register({
            targetId,
            name: `Target ${targetId}`,
            scopeNote: "local fixture",
          });
        }
        yield* fleet.migrateFleet();
      }).pipe(Effect.provide(FleetStore.layer(roots))),
    ),
  );
};

const huntFile = (roots: FleetRoots, targetId: string) =>
  join(roots.huntRoot, targetId, "hunt.sqlite");
const controlFile = (roots: FleetRoots) =>
  join(roots.configDir, "control.sqlite");

const journal = (file: string): readonly number[] => {
  const database = new Database(file, { readonly: true });
  try {
    return database
      .query<{ migration_id: number }, []>(
        "SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id",
      )
      .all()
      .map((row) => row.migration_id);
  } finally {
    database.close();
  }
};

/**
 * Rebuilds a target's file from the chain without its newest migration, as a file written
 * by the previous build would be, and returns the id it lacks. Deleting the journal row
 * instead would leave the newest migration's schema in place, and re-running it fails.
 */
const oneBehind = async (file: string): Promise<number> => {
  const keys = Object.keys(MIGRATIONS).sort();
  const newestKey = keys.at(-1) ?? "";
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${file}${suffix}`, { force: true });
  }
  await Effect.runPromise(
    Effect.scoped(
      runMigrations({
        loader: SqliteMigrator.fromRecord(
          Object.fromEntries(
            Object.entries(MIGRATIONS).filter(([key]) => key !== newestKey),
          ),
        ),
      }).pipe(Effect.provide(sqliteLayer(file))),
    ),
  );
  return Number.parseInt(newestKey, 10);
};

const backupFolders = (roots: FleetRoots): readonly string[] => {
  const backups = join(roots.configDir, BACKUPS_DIRECTORY);
  return existsSync(backups) ? readdirSync(backups).sort() : [];
};

describe("the backup before a migration", () => {
  test("a fleet one migration behind is backed up once, and the copy holds the old journal", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha", "beta"]);
    const missing = await oneBehind(huntFile(roots, "beta"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));

    expect(await run(migrationDue(roots))).toBe(true);
    const first = await run(ensureUpgradeBackup(roots, "0.2.0"));
    expect(first.outcome).toBe("taken");
    const directory = first.backup?.directory ?? "";
    expect(directory).toMatch(/\/backups\/\d{8}T\d{6}Z-v0\.1\.0$/u);
    expect(
      journal(join(directory, "targets", "beta", "hunt.sqlite")),
    ).not.toContain(missing);
    expect(
      journal(join(directory, "targets", "alpha", "hunt.sqlite")),
    ).toContain(missing);
    // The control file is copied too, and opens with the journal it had.
    expect(journal(join(directory, "control.sqlite"))).toEqual(
      journal(controlFile(roots)),
    );
    const manifest = JSON.parse(
      readFileSync(join(directory, MANIFEST_FILE), "utf8"),
    ) as BackupManifest;
    expect(manifest).toMatchObject({
      reason: "upgrade",
      fromVersion: "0.1.0",
      toVersion: "0.2.0",
      version: "0.2.0",
      configDir: roots.configDir,
    });
    expect(manifest.files.map((file) => file.path)).toEqual([
      "control.sqlite",
      "targets/alpha/hunt.sqlite",
      "targets/beta/hunt.sqlite",
    ]);
    expect(manifest.files.every((file) => file.bytes > 0)).toBe(true);

    // The restart loop: nothing ran in between, so the same pair takes no second backup.
    const second = await run(ensureUpgradeBackup(roots, "0.2.0"));
    expect(second.outcome).toBe("exists");
    expect(backupFolders(roots)).toHaveLength(1);
  });

  test("a current fleet takes none, and neither does a first install", async () => {
    const roots = newRoots();
    expect(await run(migrationDue(roots))).toBe(false);
    expect((await run(ensureUpgradeBackup(roots, "0.1.0"))).outcome).toBe(
      "none-due",
    );
    await makeFleet(roots, ["alpha"]);
    expect((await run(ensureUpgradeBackup(roots, "0.1.0"))).outcome).toBe(
      "none-due",
    );
    expect(existsSync(join(roots.configDir, BACKUPS_DIRECTORY))).toBe(false);
  });

  test("a target still behind after this version ran here takes no second copy on each start", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    // The upgrade's own backup, with alpha in it…
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "taken",
    );
    // …then 0.2.0 ran, and alpha's migration failed under it: the restart loop.
    await run(writeRunVersion(roots.configDir, "0.2.0"));
    expect(await run(migrationDue(roots))).toBe(true);
    for (let restart = 0; restart < 3; restart += 1) {
      expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
        "same-version",
      );
    }
    expect(backupFolders(roots)).toHaveLength(1);
  });

  test("a target away when the upgrade started is backed up when it comes back, once (review L7)", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha", "beta"]);
    await oneBehind(huntFile(roots, "alpha"));
    await oneBehind(huntFile(roots, "beta"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    // beta's folder is away (an unmounted disk, a folder moved aside) when 0.2.0 starts.
    const away = join(roots.configDir, "beta-away");
    renameSync(join(roots.huntRoot, "beta"), away);
    const upgrade = await run(ensureUpgradeBackup(roots, "0.2.0"));
    expect(upgrade.backup?.manifest.files.map((file) => file.path)).toEqual([
      "control.sqlite",
      "targets/alpha/hunt.sqlite",
    ]);
    await run(writeRunVersion(roots.configDir, "0.2.0"));
    // beta comes back, still on 0.1.0's chain: copied before it migrates…
    renameSync(away, join(roots.huntRoot, "beta"));
    const back = await run(ensureUpgradeBackup(roots, "0.2.0"));
    expect(back.outcome).toBe("taken");
    expect(back.backup?.manifest.files.map((file) => file.path)).toContain(
      "targets/beta/hunt.sqlite",
    );
    // …and only once, however often a start that fails on it restarts.
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "same-version",
    );
    expect(backupFolders(roots)).toHaveLength(2);
  });

  test("the same, when the start that took the upgrade backup failed before recording its version", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha", "beta"]);
    await oneBehind(huntFile(roots, "alpha"));
    await oneBehind(huntFile(roots, "beta"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    const away = join(roots.configDir, "beta-away");
    renameSync(join(roots.huntRoot, "beta"), away);
    const now = () => new Date(Date.now() + 60_000);
    expect((await run(ensureUpgradeBackup(roots, "0.2.0", now))).outcome).toBe(
      "taken",
    );
    renameSync(away, join(roots.huntRoot, "beta"));
    expect((await run(ensureUpgradeBackup(roots, "0.2.0", now))).outcome).toBe(
      "taken",
    );
    expect((await run(ensureUpgradeBackup(roots, "0.2.0", now))).outcome).toBe(
      "exists",
    );
    expect(backupFolders(roots)).toHaveLength(2);
  });

  test("something due under a version that ran here with no backup into it is copied once", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    await run(writeRunVersion(roots.configDir, "0.2.0"));
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "taken",
    );
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "same-version",
    );
    expect(backupFolders(roots)).toHaveLength(1);
  });

  test("an archived target that is behind is not due: the sweep never migrates it", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    const control = new Database(controlFile(roots));
    control.run("UPDATE targets SET archived_at = 1 WHERE id = 'alpha'");
    control.close();
    expect(await run(migrationDue(roots))).toBe(false);
  });

  test("after a run under the from-version, the same pair is backed up again", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    const taken = await run(
      ensureUpgradeBackup(roots, "0.2.0", () => new Date(Date.now() - 60_000)),
    );
    expect(taken.outcome).toBe("taken");
    // 0.1.0 ran again (a downgrade and back), so its data is not the backup's any more.
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "taken",
    );
    expect(backupFolders(roots)).toHaveLength(2);
  });

  test("a backup that cannot be written fails with a sentence, and nothing migrates", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    const missing = await oneBehind(huntFile(roots, "alpha"));
    // `backups` is a file, so no folder can be made under it.
    writeFileSync(join(roots.configDir, BACKUPS_DIRECTORY), "not a folder");

    const error = await failure(ensureUpgradeBackup(roots, "0.2.0"));
    expect(error._tag).toBe("BackupError");
    expect(error.reason).toContain(join(roots.configDir, BACKUPS_DIRECTORY));

    // Through the fleet, as a release builds it: the layer fails before any migration.
    const opened = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(FleetStore, (fleet) => fleet.migrateFleet()).pipe(
            Effect.provide(
              FleetStore.layer(roots, {
                upgradeBackup: { toVersion: "0.2.0" },
              }),
            ),
          ),
        ),
      ),
    );
    expect(opened._tag).toBe("Failure");
    if (opened._tag === "Failure") {
      // Carried as an `open` failure's cause, so the layer's error type is unchanged.
      expect(opened.failure).toBeInstanceOf(DatabaseError);
      expect(opened.failure.cause).toBeInstanceOf(BackupError);
    }
    expect(journal(huntFile(roots, "alpha"))).not.toContain(missing);
  });

  test("the fleet takes the backup before it migrates, and migrates after", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    const missing = await oneBehind(huntFile(roots, "alpha"));
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) => fleet.migrateFleet()).pipe(
          Effect.provide(
            FleetStore.layer(roots, { upgradeBackup: { toVersion: "0.2.0" } }),
          ),
        ),
      ),
    );
    expect(journal(huntFile(roots, "alpha"))).toContain(missing);
    const [backup] = await run(listBackups(roots.configDir));
    expect(
      journal(join(backup?.directory ?? "", "targets", "alpha", "hunt.sqlite")),
    ).not.toContain(missing);
  });

  test("a copy taken while another connection writes in WAL mode is consistent", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    const writer = new Database(huntFile(roots, "alpha"));
    try {
      writer.run("PRAGMA journal_mode = WAL");
      writer.run("PRAGMA wal_autocheckpoint = 0");
      writer.run("CREATE TABLE backup_probe (n INTEGER NOT NULL)");
      for (let n = 0; n < 100; n += 1) {
        writer.run("INSERT INTO backup_probe (n) VALUES (?)", [n]);
      }
      // Uncommitted rows must not be in the copy; committed ones, still in the WAL, must.
      writer.run("BEGIN");
      writer.run("INSERT INTO backup_probe (n) VALUES (-1)");
      expect(existsSync(`${huntFile(roots, "alpha")}-wal`)).toBe(true);
      const { directory } = await run(
        takeBackup({
          roots,
          reason: "manual",
          fromVersion: "0.1.0",
          toVersion: "0.1.0",
          now: new Date(),
        }),
      );
      writer.run("ROLLBACK");
      const copy = new Database(
        join(directory, "targets", "alpha", "hunt.sqlite"),
        { readonly: true },
      );
      const counted = copy
        .query<{ c: number; low: number }, []>(
          "SELECT count(*) AS c, min(n) AS low FROM backup_probe",
        )
        .get();
      copy.close();
      expect(counted).toEqual({ c: 100, low: 0 });
    } finally {
      writer.close();
    }
  });

  test("a database ahead of this build is not 'due', and the fleet refuses it: '<file> was written by another build of bit: its migration journal holds <entry>'", async () => {
    // Release design §4: "a newer database under older code is refused at startup by the
    // migrator". The sentence: "<file> was written by another build of bit: its migration
    // journal holds <entry>, which this build's chain (through <newest>) does not have, so
    // it is left untouched — start this server on a fresh data folder".
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    const database = new Database(huntFile(roots, "alpha"));
    database.run(
      "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9000, 'from_a_newer_build')",
    );
    database.close();
    expect(await run(migrationDue(roots))).toBe(false);
    const opened = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(FleetStore, (fleet) => fleet.targets()).pipe(
            Effect.provide(
              FleetStore.layer(roots, {
                upgradeBackup: { toVersion: "0.1.0" },
              }),
            ),
          ),
        ),
      ),
    );
    expect(opened._tag).toBe("Failure");
    if (opened._tag === "Failure") {
      expect(String((opened.failure as { reason?: string }).reason)).toContain(
        `${huntFile(roots, "alpha")} was written by another build of bit: its migration journal holds 9000_from_a_newer_build`,
      );
    }
    expect(backupFolders(roots)).toEqual([]);
  });
});

describe("a start no restart can fix (release design §4: exit status 3)", () => {
  const openCause = async (roots: FleetRoots) => {
    const opened = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) => fleet.migrateFleet()).pipe(
          Effect.provide(
            FleetStore.layer(roots, {
              upgradeBackup: { toVersion: "0.2.0" },
            }),
          ),
        ),
      ),
    );
    if (opened._tag === "Success")
      throw new Error("opened, but should not have");
    return opened.cause;
  };

  test("a backup that could not be taken is final, and says nothing migrated", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    writeFileSync(join(roots.configDir, BACKUPS_DIRECTORY), "not a folder");
    const final = finalStartupFailure(await openCause(roots));
    expect(final?.kind).toBe("backup");
    expect(final?.sentence).toContain(
      "bit did not start: the backup due before migrating could not be taken, so nothing was migrated",
    );
  });

  test("a database that cannot be read for the due check says so, not that a backup failed (fus review n6)", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    await oneBehind(huntFile(roots, "alpha"));
    const folder = dirname(huntFile(roots, "alpha"));
    chmodSync(folder, 0o555);
    try {
      const final = finalStartupFailure(await openCause(roots));
      expect(final?.kind).toBe("backup");
      expect(final?.sentence).toContain(
        "bit did not start: it could not read its databases to tell whether a migration is due, so nothing was backed up or migrated: could not read",
      );
      expect(final?.sentence).not.toContain("could not be taken");
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(backupFolders(roots)).toEqual([]);
  });

  test("a control database that does not migrate is final", async () => {
    const roots = newRoots();
    mkdirSync(roots.configDir, { recursive: true });
    // A `targets` table and no journal: the baseline's CREATE TABLE fails.
    const control = new Database(controlFile(roots));
    control.run("CREATE TABLE targets (id TEXT)");
    control.close();
    const final = finalStartupFailure(await openCause(roots));
    expect(final?.kind).toBe("control-migration");
    expect(final?.sentence).toContain(
      "bit did not start: control.sqlite did not migrate",
    );
  });

  test("any other failure is not final, so the service restarts as usual", async () => {
    expect(finalStartupFailure(Cause.fail(new Error("anything else")))).toBe(
      undefined,
    );
  });
});

describe("pruning", () => {
  /** A finished backup with only a manifest, at a given time. */
  const fake = (
    roots: FleetRoots,
    name: string,
    manifest: Partial<BackupManifest> & { createdAt: string },
  ) => {
    const directory = join(roots.configDir, BACKUPS_DIRECTORY, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, MANIFEST_FILE),
      JSON.stringify({
        version: "1.0.0",
        reason: "manual",
        fromVersion: "1.0.0",
        toVersion: "1.0.0",
        configDir: roots.configDir,
        huntRoot: roots.huntRoot,
        files: [],
        ...manifest,
      }),
    );
    return directory;
  };
  const at = (minute: number) =>
    new Date(Date.UTC(2026, 11, 18, 10, minute)).toISOString();

  test("keeps five of each reason", async () => {
    const roots = newRoots();
    for (let n = 0; n < 7; n += 1) {
      fake(roots, `m${String(n)}`, { createdAt: at(n), reason: "manual" });
      fake(roots, `u${String(n)}`, {
        createdAt: at(n),
        reason: "upgrade",
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
      });
    }
    const removed = await run(pruneBackups(roots.configDir));
    expect(
      removed
        .map((path) => path.split("/").at(-1) ?? "")
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["m0", "m1", "u0", "u1"]);
    expect(backupFolders(roots)).toEqual([
      "m2",
      "m3",
      "m4",
      "m5",
      "m6",
      "u2",
      "u3",
      "u4",
      "u5",
      "u6",
    ]);
  });

  test("never deletes the newest backup of a from-version, however old", async () => {
    const roots = newRoots();
    // The one backup taken before 0.9.0 was left behind is the oldest of all.
    fake(roots, "u-old", {
      createdAt: at(0),
      reason: "upgrade",
      fromVersion: "0.9.0",
      toVersion: "1.0.0",
    });
    fake(roots, "u-older-same", {
      createdAt: at(1),
      reason: "upgrade",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
    });
    for (let n = 2; n < 9; n += 1) {
      fake(roots, `u${String(n)}`, {
        createdAt: at(n),
        reason: "upgrade",
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
      });
    }
    const removed = await run(pruneBackups(roots.configDir));
    expect(
      removed
        .map((path) => path.split("/").at(-1) ?? "")
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["u2", "u3"]);
    expect(backupFolders(roots)).toContain("u-old");
    expect(backupFolders(roots)).toContain("u-older-same");
  });

  test("a folder without a manifest is not listed and not pruned", async () => {
    const roots = newRoots();
    mkdirSync(
      join(
        roots.configDir,
        BACKUPS_DIRECTORY,
        "20261218T100000Z-before-restore",
      ),
      {
        recursive: true,
      },
    );
    expect(await run(listBackups(roots.configDir))).toEqual([]);
    expect(await run(pruneBackups(roots.configDir))).toEqual([]);
    expect(backupFolders(roots)).toEqual(["20261218T100000Z-before-restore"]);
  });
});

describe("restore", () => {
  const backedUp = async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    const missing = await oneBehind(huntFile(roots, "alpha"));
    await run(writeRunVersion(roots.configDir, "0.1.0"));
    const taken = await run(ensureUpgradeBackup(roots, "0.2.0"));
    const directory = taken.backup?.directory ?? "";
    // Then the newer build migrated it.
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) => fleet.migrateFleet()).pipe(
          Effect.provide(FleetStore.layer(roots)),
        ),
      ),
    );
    await run(writeRunVersion(roots.configDir, "0.2.0"));
    expect(journal(huntFile(roots, "alpha"))).toContain(missing);
    return { roots, directory, missing };
  };

  test("puts the old journal back and moves the current databases aside", async () => {
    const { roots, directory, missing } = await backedUp();
    const result = await run(
      restoreBackup({ roots, backupDirectory: directory, now: new Date() }),
    );
    expect(journal(huntFile(roots, "alpha"))).not.toContain(missing);
    expect(result.movedAsideTo).toMatch(/-before-restore$/u);
    expect(
      journal(join(result.movedAsideTo, "targets", "alpha", "hunt.sqlite")),
    ).toContain(missing);
    expect(existsSync(join(result.movedAsideTo, "control.sqlite"))).toBe(true);
    // The next start of the newer build migrates again, with a fresh backup first.
    expect(
      readFileSync(join(roots.configDir, VERSION_FILE), "utf8").trim(),
    ).toBe("0.1.0");
    expect((await run(ensureUpgradeBackup(roots, "0.2.0"))).outcome).toBe(
      "taken",
    );
  });

  test("a write after the backup is listed as changed since, and so is a new target", async () => {
    const { roots, directory } = await backedUp();
    const [backup] = await run(listBackups(roots.configDir));
    if (backup === undefined) throw new Error("no backup");
    // The migration above already wrote alpha's file after the backup.
    const later = Date.now() / 1000 + 5;
    utimesSync(huntFile(roots, "alpha"), later, later);
    await makeFleet(roots, ["gamma"]);
    const changed = await run(changedSinceBackup(roots, backup.manifest));
    expect(changed).toContain(huntFile(roots, "alpha"));
    expect(changed).toContain(
      `${huntFile(roots, "gamma")} (created after the backup)`,
    );
    expect(directory).toBe(backup.directory);
  });

  test("the backup's browser sessions are not brought back (round lan)", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    // A session stored before the backup: a device signed in at the time.
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(FleetStore, (fleet) =>
          fleet.browserSessions.insert({
            tokenHash: "a".repeat(64),
            sessionId: "ses_from_before",
            issuedAt: 1,
            expiresAt: Number.MAX_SAFE_INTEGER,
            lastUsedAt: Number.MAX_SAFE_INTEGER - 1,
          }),
        ).pipe(Effect.provide(FleetStore.layer(roots))),
      ),
    );
    const taken = await run(
      takeBackup({
        roots,
        reason: "manual",
        fromVersion: "0.1.0",
        toVersion: "0.1.0",
        now: new Date(),
      }),
    );
    const result = await run(
      restoreBackup({
        roots,
        backupDirectory: taken.directory,
        now: new Date(),
      }),
    );
    expect(result.sessionsEnded).toBe(1);
    const control = new Database(join(roots.configDir, "control.sqlite"), {
      readonly: true,
    });
    const rows = control
      .query("SELECT count(*) AS n FROM browser_sessions")
      .get();
    control.close();
    expect(rows).toEqual({ n: 0 });
    // The backup itself still holds it: a restore takes nothing out of a backup.
    const kept = new Database(join(taken.directory, "control.sqlite"), {
      readonly: true,
    });
    const inBackup = kept
      .query("SELECT count(*) AS n FROM browser_sessions")
      .get();
    kept.close();
    expect(inBackup).toEqual({ n: 1 });
  });

  test("a target created after the backup keeps its folder and database", async () => {
    const { roots, directory } = await backedUp();
    await makeFleet(roots, ["gamma"]);
    await run(
      restoreBackup({ roots, backupDirectory: directory, now: new Date() }),
    );
    expect(existsSync(huntFile(roots, "gamma"))).toBe(true);
  });

  test("a folder without a manifest is refused, and nothing is moved", async () => {
    const { roots, missing } = await backedUp();
    const notABackup = join(roots.configDir, "somewhere");
    mkdirSync(join(notABackup, "targets", "alpha"), { recursive: true });
    writeFileSync(join(notABackup, "control.sqlite"), "");
    const error = await failure(
      restoreBackup({ roots, backupDirectory: notABackup, now: new Date() }),
    );
    expect(error.reason).toContain("is not a backup");
    expect(journal(huntFile(roots, "alpha"))).toContain(missing);
    expect(
      backupFolders(roots).some((name) => name.endsWith("-before-restore")),
    ).toBe(false);
  });

  test("a backup named through a symlink or a relative path is the same backup (review L3)", async () => {
    const { roots, directory } = await backedUp();
    const link = join(roots.configDir, "link-to-backup");
    symlinkSync(directory, link);
    const [listed] = await run(listBackups(roots.configDir));
    expect((await run(readBackup(roots, link))).directory).toBe(
      listed?.directory ?? "",
    );
    const fromCwd = relative(process.cwd(), directory);
    expect((await run(readBackup(roots, fromCwd))).directory).toBe(
      listed?.directory ?? "",
    );
  });

  test("another config folder's backup is refused before anything is read from it (review n6)", async () => {
    const { roots, directory } = await backedUp();
    const other = newRoots();
    const error = await failure(readBackup(other, directory));
    expect(error.reason).toContain(`is a backup of ${roots.configDir}`);
  });

  test("restoring a backup from before any release ran here leaves no version file (review L8)", async () => {
    const roots = newRoots();
    await makeFleet(roots, ["alpha"]);
    // A source run's manual backup: no version file, so from `unknown`.
    const taken = await run(
      takeBackup({
        roots,
        reason: "manual",
        fromVersion: "unknown",
        toVersion: "source",
        now: new Date(),
      }),
    );
    await run(
      restoreBackup({
        roots,
        backupDirectory: taken.directory,
        now: new Date(),
      }),
    );
    expect(existsSync(join(roots.configDir, VERSION_FILE))).toBe(false);
  });

  test("a backup of another config folder is refused, and nothing is moved", async () => {
    const { roots, directory, missing } = await backedUp();
    const other = newRoots();
    const error = await failure(
      restoreBackup({
        roots: other,
        backupDirectory: directory,
        now: new Date(),
      }),
    );
    expect(error.reason).toContain(`is a backup of ${roots.configDir}`);
    expect(existsSync(other.huntRoot)).toBe(false);
    expect(existsSync(join(other.configDir, BACKUPS_DIRECTORY))).toBe(false);
    // Its own installation is untouched too.
    expect(journal(huntFile(roots, "alpha"))).toContain(missing);
  });
});

describe("the refusal of a newer data folder (review n4)", () => {
  const sentence =
    "/cfg/control.sqlite was written by another build of bit: its migration journal holds 61 x, which this build's chain (through 60 y) does not have, so it is left untouched — start this server on a fresh data folder";
  const newest = {
    directory: "/cfg/backups/20261218T000000Z-v0.0.0-a",
    manifest: {
      version: "0.0.0-b",
      createdAt: "2026-12-18T00:00:00.000Z",
      reason: "upgrade",
      fromVersion: "0.0.0-a",
      toVersion: "0.0.0-b",
      configDir: "/cfg",
      huntRoot: "/cfg/targets",
      files: [],
    },
  } as const;

  test("leads with the newest backup and its bit restore line; a fresh folder is the fallback", () => {
    const advice = withRestoreAdvice(sentence, newest);
    expect(advice).toBe(
      "/cfg/control.sqlite was written by another build of bit: its migration journal holds 61 x, which this build's chain (through 60 y) does not have, so it is left untouched. The newest backup is /cfg/backups/20261218T000000Z-v0.0.0-a (taken by 0.0.0-b before 0.0.0-a → 0.0.0-b); `bit restore /cfg/backups/20261218T000000Z-v0.0.0-a` puts it back. Otherwise, start this server on a fresh data folder.",
    );
    expect(advice.indexOf("bit restore")).toBeLessThan(
      advice.indexOf("fresh data folder"),
    );
  });

  test("a manual backup is named as one, not as an upgrade from a version to itself", () => {
    const manual = {
      directory: "/cfg/backups/20261218T000000Z-v0.0.0-b",
      manifest: {
        ...newest.manifest,
        reason: "manual",
        fromVersion: "0.0.0-b",
      },
    } as const;
    expect(withRestoreAdvice("other", manual)).toBe(
      "other. The newest backup is /cfg/backups/20261218T000000Z-v0.0.0-b (made by bit backup under 0.0.0-b at 2026-12-18T00:00:00.000Z); `bit restore /cfg/backups/20261218T000000Z-v0.0.0-b` puts it back.",
    );
  });

  test("without a backup it is the sentence as it was", () => {
    expect(withRestoreAdvice(sentence, undefined)).toBe(sentence);
    expect(withRestoreAdvice("other", newest)).toEndWith("puts it back.");
  });
});
