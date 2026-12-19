/**
 * Backups of every database, before any migration and on request (release design §4).
 *
 * **When.** A released build, on start, asks {@link migrationDue} before anything is opened
 * for writing: is any database — `control.sqlite`, or the `hunt.sqlite` of a registered,
 * unarchived target, which is what the startup sweep migrates — missing a migration this
 * build declares? If so, {@link ensureUpgradeBackup} copies **every** database first and
 * only then lets the fleet open and migrate. `bit backup` takes one any time
 * ({@link takeBackup} with reason `manual`). A source run takes none (`fleet.ts`): it has
 * no version to name a backup by, and its data is a dev folder.
 *
 * **How.** `VACUUM INTO` per file, on a read-only connection: a consistent copy of the
 * database as one transaction sees it, WAL included, taken while the server may be running
 * and writing — no lock is held past the copy. The destination is a bound parameter. Into
 * `<configDir>/backups/<UTC time>-v<from version>/`, `control.sqlite` and
 * `targets/<id>/hunt.sqlite`, then `manifest.json` last, so a folder without a manifest is
 * a backup that did not finish and is never offered for a restore.
 *
 * **One upgrade backup per version change.** `Restart=on-failure` looping on a failed start
 * would otherwise take a backup per attempt and prune away the one taken before anything
 * migrated. So an upgrade backup for the same from→to pair is not taken twice — unless
 * `<configDir>/version` was written after it (a run under `from` since, or a restore, which
 * writes it), when the data it holds is no longer the data on disk.
 *
 * **Kept:** the newest 5 `upgrade` and the newest 5 `manual` backups, and never the newest
 * of each from-version, whatever its age: the copy taken just before a version change is
 * the one a restore needs. Folders without a manifest (a `-before-restore` folder, a
 * backup cut short) are not bit's to prune.
 *
 * **Restore** ({@link restoreBackup}) is "undo an upgrade", not point-in-time recovery:
 * the current databases are moved aside into `backups/<time>-before-restore/` and the
 * backup's are copied into place. The CLI refuses it while the server runs and says what
 * changed since ({@link changedSinceBackup}).
 *
 * Exported to the CLI as `@bit/server/backups`, so nothing here may start a server.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { Data, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqliteMigrator } from "@effect/sql-sqlite-bun";

import {
  CONTROL_FILE,
  HUNT_FILE,
  PASSWORD_SETTING_KEY,
  TARGETS_DIRECTORY,
} from "./fleet";
import type { FleetRoots } from "./fleet";

export type { FleetRoots };
import { controlMigrationLoader } from "./controlMigrations";
import { migrationLoader } from "./migrations";
import { readOnlySqliteLayer, sqliteLayer } from "./sql";
import { VERSION_FILE } from "../release";

/** Under `BIT_CONFIG_DIR`. */
export const BACKUPS_DIRECTORY = "backups";
/** The file a finished backup ends with. */
export const MANIFEST_FILE = "manifest.json";
/** `<configDir>/version`: the version that last ran here (defined beside the release). */
export { VERSION_FILE };
/** How many of each reason are kept (besides the newest of each from-version). */
export const KEEP_PER_REASON = 5;
/** What the from-version is when `<configDir>/version` does not exist yet. */
export const UNKNOWN_VERSION = "unknown";

export type BackupReason = "upgrade" | "manual";

export interface BackupFile {
  /** Relative to the backup folder: `control.sqlite` or `targets/<id>/hunt.sqlite`. */
  readonly path: string;
  readonly bytes: number;
  /** The source file's (or its `-wal`'s, whichever is newer) mtime when it was copied. */
  readonly sourceMtimeMs: number;
}

export interface BackupManifest {
  /** The bit version that took the backup. */
  readonly version: string;
  readonly createdAt: string;
  readonly reason: BackupReason;
  /** The version that last ran on these databases (`<configDir>/version`). */
  readonly fromVersion: string;
  /** The version about to run (upgrade), or the one running (manual). */
  readonly toVersion: string;
  /** The installation the backup belongs to, resolved. A restore elsewhere is refused. */
  readonly configDir: string;
  /** Where its target databases were, resolved. */
  readonly huntRoot: string;
  readonly files: readonly BackupFile[];
}

const ManifestSchema = Schema.Struct({
  version: Schema.String,
  createdAt: Schema.String,
  reason: Schema.Literals(["upgrade", "manual"]),
  fromVersion: Schema.String,
  toVersion: Schema.String,
  configDir: Schema.String,
  huntRoot: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      bytes: Schema.Finite,
      sourceMtimeMs: Schema.Finite,
    }),
  ),
});

/** A backup that could not be taken, listed, pruned or restored, said as one sentence. */
export class BackupError extends Data.TaggedError("BackupError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /**
   * `"check"` when the failure was in deciding whether a backup is due — reading the
   * databases' journals — rather than in taking one (fus review n6): no backup was
   * attempted, and the sentence must not say one failed.
   */
  readonly stage?: "check";
}> {
  override get message(): string {
    return this.reason;
  }
}

/** One backup on disk. */
export interface Backup {
  readonly directory: string;
  readonly manifest: BackupManifest;
}

const attempt = <A>(reason: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new BackupError({
        reason: `${reason}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });

/** One database file this installation holds, with where it goes in a backup. */
interface DatabaseFile {
  /** Absolute. */
  readonly source: string;
  /** Relative to a backup folder. */
  readonly path: string;
  /** `undefined` for `control.sqlite`. */
  readonly targetId: string | undefined;
}

const controlFile = (roots: FleetRoots): DatabaseFile => ({
  source: join(roots.configDir, CONTROL_FILE),
  path: CONTROL_FILE,
  targetId: undefined,
});

/** Every target database under `HUNT_ROOT` that exists, sorted by target id. */
const targetFiles = (roots: FleetRoots): readonly DatabaseFile[] => {
  if (!existsSync(roots.huntRoot)) return [];
  return readdirSync(roots.huntRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((targetId) => {
      const source = join(roots.huntRoot, targetId, HUNT_FILE);
      return existsSync(source)
        ? [
            {
              source,
              path: `${TARGETS_DIRECTORY}/${targetId}/${HUNT_FILE}`,
              targetId,
            },
          ]
        : [];
    });
};

/** Every database file that exists: control first, then each target's. */
const databaseFiles = (roots: FleetRoots): readonly DatabaseFile[] => [
  ...(existsSync(controlFile(roots).source) ? [controlFile(roots)] : []),
  ...targetFiles(roots),
];

/** Runs `use` on a read-only connection to `file`. */
const readOnly = <A, E>(
  file: string,
  use: Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, BackupError> =>
  Effect.scoped(use.pipe(Effect.provide(readOnlySqliteLayer(file)))).pipe(
    Effect.mapError(
      (error) =>
        new BackupError({
          reason: `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
          cause: error,
        }),
    ),
  );

/**
 * The server password's stored hash in one control file, read only (lan review n1, n2):
 * `bit start` while running compares a typed `BIT_PASSWORD` with it, and `bit restore` says
 * when a backup would bring back a different one. `undefined` when the file holds none or
 * cannot be read.
 */
export const storedPasswordHash = (
  file: string,
): Effect.Effect<string | undefined> =>
  existsSync(file)
    ? readOnly(
        file,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'`;
          if (tables.length === 0) return undefined;
          const rows = yield* sql<{ readonly value: string }>`
            SELECT value FROM settings WHERE key = ${PASSWORD_SETTING_KEY}`;
          const value = rows[0]?.value;
          return value === undefined || value === "" ? undefined : value;
        }),
      ).pipe(Effect.orElseSucceed(() => undefined))
    : Effect.succeed(undefined);

/** The migration ids a database's journal holds; none when it has no journal yet. */
const journalIds = (file: string) =>
  readOnly(
    file,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const journals = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
      if (journals.length === 0) return new Set<number>();
      const rows = yield* sql<{ readonly migration_id: number }>`
        SELECT migration_id FROM effect_sql_migrations`;
      return new Set(rows.map((row) => row.migration_id));
    }),
  );

/**
 * The targets the startup sweep would migrate: registered and not archived. `undefined`
 * when the control database has no registry to read, in which case every target file
 * counts.
 */
const sweptTargets = (control: string) =>
  readOnly(
    control,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'targets'`;
      if (tables.length === 0) return undefined;
      const rows = yield* sql<{ readonly id: string }>`
        SELECT id FROM targets WHERE archived_at IS NULL`;
      return new Set(rows.map((row) => row.id));
    }),
  );

const declaredIds = <R>(loader: SqliteMigrator.Loader<R>) =>
  loader.pipe(
    Effect.map((resolved) => resolved.map(([id]) => id)),
    Effect.mapError(
      (cause) =>
        new BackupError({
          reason: "could not list this build's migrations",
          cause,
        }),
    ),
  );

/**
 * The databases starting this build would migrate, as paths within a backup
 * (`control.sqlite`, `targets/<id>/hunt.sqlite`): each one whose journal lacks an id its
 * chain declares. Reads only, on read-only connections. A database that does not exist yet
 * is not due (creating it migrates nothing that was there). A journal *ahead* of this build
 * is not "due" either: the fleet refuses it by name (`foreignJournal`).
 */
export const dueDatabases = (
  roots: FleetRoots,
): Effect.Effect<readonly string[], BackupError> =>
  Effect.gen(function* () {
    const control = controlFile(roots);
    const huntIds = yield* declaredIds(migrationLoader);
    const controlIds = yield* declaredIds(controlMigrationLoader);
    const lacks = (journal: ReadonlySet<number>, declared: readonly number[]) =>
      declared.some((id) => !journal.has(id));
    const due: string[] = [];
    let swept: ReadonlySet<string> | undefined;
    if (existsSync(control.source)) {
      if (lacks(yield* journalIds(control.source), controlIds)) {
        // A registry not yet migrated may not have the shape `sweptTargets` reads: every
        // target file counts then, as it does with no registry at all.
        due.push(control.path);
      } else {
        swept = yield* sweptTargets(control.source);
      }
    }
    for (const file of targetFiles(roots)) {
      if (
        swept !== undefined &&
        file.targetId !== undefined &&
        !swept.has(file.targetId)
      )
        continue;
      if (lacks(yield* journalIds(file.source), huntIds)) due.push(file.path);
    }
    return due;
  }).pipe(
    Effect.mapError(
      (error) =>
        new BackupError({
          reason: error.reason,
          cause: error.cause,
          stage: "check",
        }),
    ),
  );

/** Whether starting this build would migrate any database ({@link dueDatabases}). */
export const migrationDue = (
  roots: FleetRoots,
): Effect.Effect<boolean, BackupError> =>
  Effect.map(dueDatabases(roots), (due) => due.length > 0);

/** `yyyymmddThhmmssZ`, UTC. */
export const backupTimestamp = (now: Date): string =>
  now
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");

/** A folder name for a backup's time and from-version, made unique within `backups/`. */
const freshFolder = (backups: string, base: string): string => {
  let candidate = join(backups, base);
  for (let n = 2; existsSync(candidate); n += 1) {
    candidate = join(backups, `${base}-${String(n)}`);
  }
  return candidate;
};

/** The newer of a database's own mtime and its `-wal`'s. */
const sourceMtime = (file: string): number => {
  const own = statSync(file).mtimeMs;
  const wal = `${file}-wal`;
  return existsSync(wal) ? Math.max(own, statSync(wal).mtimeMs) : own;
};

/** A file name a backup folder may use: never a path out of it. */
const safeFolderPart = (value: string): string =>
  value.replace(/[^A-Za-z0-9._+-]/gu, "_");

/**
 * Copies every database into a new backup folder, writes its manifest, then prunes.
 *
 * Each copy is `VACUUM INTO` on a read-only connection to the source, so it is consistent
 * while the server writes. A failure leaves a folder without a manifest, which is never
 * listed, restored or pruned, and fails with the sentence — the caller decides what that
 * means (startup stops).
 */
export const takeBackup = (input: {
  readonly roots: FleetRoots;
  readonly reason: BackupReason;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly now: Date;
}): Effect.Effect<Backup, BackupError> =>
  Effect.gen(function* () {
    const { roots } = input;
    const backups = join(roots.configDir, BACKUPS_DIRECTORY);
    yield* attempt(`could not create ${backups}`, () =>
      mkdirSync(backups, { recursive: true, mode: 0o700 }),
    );
    const directory = freshFolder(
      backups,
      `${backupTimestamp(input.now)}-v${safeFolderPart(input.fromVersion)}`,
    );
    yield* attempt(`could not create ${directory}`, () =>
      mkdirSync(directory, { mode: 0o700 }),
    );
    const files: BackupFile[] = [];
    for (const file of databaseFiles(roots)) {
      const destination = join(directory, file.path);
      yield* attempt(`could not create ${dirname(destination)}`, () =>
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 }),
      );
      const sourceMtimeMs = sourceMtime(file.source);
      yield* readOnly(
        file.source,
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`VACUUM INTO ${destination}`,
        ),
      ).pipe(
        Effect.mapError(
          (error) =>
            new BackupError({
              reason: `could not back up ${file.source} into ${destination}: ${error.reason}`,
              cause: error,
            }),
        ),
      );
      files.push({
        path: file.path,
        bytes: statSync(destination).size,
        sourceMtimeMs,
      });
    }
    const manifest: BackupManifest = {
      version: input.toVersion,
      createdAt: input.now.toISOString(),
      reason: input.reason,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      configDir: resolve(roots.configDir),
      huntRoot: resolve(roots.huntRoot),
      files,
    };
    yield* attempt(`could not write ${join(directory, MANIFEST_FILE)}`, () =>
      writeFileSync(
        join(directory, MANIFEST_FILE),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      ),
    );
    yield* pruneBackups(roots.configDir);
    return { directory, manifest };
  });

/** One backup folder's manifest, or `undefined` when it has none or it does not read. */
const readManifest = (directory: string): BackupManifest | undefined => {
  const file = join(directory, MANIFEST_FILE);
  if (!existsSync(file)) return undefined;
  try {
    return Schema.decodeUnknownSync(ManifestSchema)(
      JSON.parse(readFileSync(file, "utf8")),
    );
  } catch {
    return undefined;
  }
};

/** Every finished backup of this installation, newest first. */
export const listBackups = (
  configDir: string,
): Effect.Effect<readonly Backup[], BackupError> =>
  attempt(`could not list ${join(configDir, BACKUPS_DIRECTORY)}`, () => {
    const backups = join(configDir, BACKUPS_DIRECTORY);
    if (!existsSync(backups)) return [];
    return readdirSync(backups, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const directory = join(backups, entry.name);
        const manifest = readManifest(directory);
        return manifest === undefined ? [] : [{ directory, manifest }];
      })
      .sort(
        (a, b) =>
          Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt) ||
          b.directory.localeCompare(a.directory),
      );
  });

/**
 * Deletes the backups past {@link KEEP_PER_REASON} of each reason, never the newest of each
 * from-version, and returns the folders it removed.
 */
export const pruneBackups = (
  configDir: string,
): Effect.Effect<readonly string[], BackupError> =>
  Effect.gen(function* () {
    const all = yield* listBackups(configDir);
    const keep = new Set<string>();
    const newestOf = new Set<string>();
    for (const reason of ["upgrade", "manual"] as const) {
      const ofReason = all.filter(
        (backup) => backup.manifest.reason === reason,
      );
      for (const backup of ofReason.slice(0, KEEP_PER_REASON)) {
        keep.add(backup.directory);
      }
      for (const backup of ofReason) {
        // Newest first, so the first one seen per from-version is its newest.
        const key = backup.manifest.fromVersion;
        if (!newestOf.has(`${reason}\0${key}`)) {
          newestOf.add(`${reason}\0${key}`);
          keep.add(backup.directory);
        }
      }
    }
    const removed: string[] = [];
    for (const backup of all) {
      if (keep.has(backup.directory)) continue;
      yield* attempt(`could not remove ${backup.directory}`, () =>
        rmSync(backup.directory, { recursive: true, force: true }),
      );
      removed.push(backup.directory);
    }
    return removed;
  });

/** The version that last ran here, and when that was written. */
export const lastRunVersion = (
  configDir: string,
): { readonly version: string; readonly writtenAtMs: number } => {
  const file = join(configDir, VERSION_FILE);
  try {
    const version = readFileSync(file, "utf8").trim();
    return {
      version: version === "" ? UNKNOWN_VERSION : version,
      writtenAtMs: statSync(file).mtimeMs,
    };
  } catch {
    return { version: UNKNOWN_VERSION, writtenAtMs: 0 };
  }
};

/** Records the version that is running here now. */
export const writeRunVersion = (
  configDir: string,
  version: string,
): Effect.Effect<void, BackupError> =>
  attempt(`could not write ${join(configDir, VERSION_FILE)}`, () =>
    writeFileSync(join(configDir, VERSION_FILE), `${version}\n`, {
      mode: 0o600,
    }),
  );

/**
 * Backs up every database when starting `toVersion` would migrate one, once per from→to
 * pair (see the module comment). `"none-due"`: nothing would migrate, nothing copied
 * (a first install included). `"same-version"`: something is due, but `toVersion` already
 * ran here and the newest backup taken on the way into it holds every database still due —
 * a target that failed to migrate under it — so no copy is taken. `"exists"`: this pair's
 * backup is already there, still holds the data on disk, and holds every database due.
 * `"taken"`: a new one.
 *
 * **Keyed on what a backup holds, not on the version alone** (release review L7). A
 * target whose folder was absent when the upgrade started (an unmounted `HUNT_ROOT` disk,
 * a folder moved aside) is in no backup; when it comes back it is due under a version that
 * already ran, and it is copied before it migrates. Once that copy exists it covers the
 * target, so a target that keeps failing still takes one copy, not one per restart.
 */
export const ensureUpgradeBackup = (
  roots: FleetRoots,
  toVersion: string,
  now: () => Date = () => new Date(),
): Effect.Effect<
  {
    readonly outcome: "none-due" | "same-version" | "exists" | "taken";
    readonly backup?: Backup;
  },
  BackupError
> =>
  Effect.gen(function* () {
    const due = yield* dueDatabases(roots);
    if (due.length === 0) return { outcome: "none-due" as const };
    const last = lastRunVersion(roots.configDir);
    const holdsEveryDue = (backup: Backup) =>
      due.every((path) =>
        backup.manifest.files.some((file) => file.path === path),
      );
    const upgrades = (yield* listBackups(roots.configDir)).filter(
      (backup) =>
        backup.manifest.reason === "upgrade" &&
        backup.manifest.toVersion === toVersion,
    );
    if (last.version === toVersion) {
      // This version already ran here, so what is still due is a target whose migration
      // failed under it, or one that was away when it started. The backup taken on the way
      // into this version is the one that matters, and copying again on every start of a
      // fleet with one broken target would fill the disk with copies of the same broken
      // file and prune the useful one away — unless it lacks a database now due.
      const newestInto = upgrades[0];
      if (newestInto !== undefined && holdsEveryDue(newestInto)) {
        return { outcome: "same-version" as const };
      }
    } else {
      const existing = upgrades.find(
        (backup) =>
          backup.manifest.fromVersion === last.version &&
          Date.parse(backup.manifest.createdAt) >= Math.floor(last.writtenAtMs),
      );
      if (existing !== undefined && holdsEveryDue(existing)) {
        return { outcome: "exists" as const, backup: existing };
      }
    }
    const backup = yield* takeBackup({
      roots,
      reason: "upgrade",
      fromVersion: last.version,
      toVersion,
      now: now(),
    });
    return { outcome: "taken" as const, backup };
  });

/** Where one manifest file lives in this installation now. */
const livePath = (roots: FleetRoots, path: string): string | undefined => {
  if (path === CONTROL_FILE) return join(roots.configDir, CONTROL_FILE);
  const match = /^targets\/([a-z0-9][a-z0-9_-]{0,63})\/hunt\.sqlite$/u.exec(
    path,
  );
  return match?.[1] === undefined
    ? undefined
    : join(roots.huntRoot, match[1], HUNT_FILE);
};

/**
 * The databases written since `manifest` was taken: a file in it whose database or `-wal`
 * is newer than its copy's source was, and a target database that is not in it at all
 * (created since). Each as a path the operator can read.
 */
export const changedSinceBackup = (
  roots: FleetRoots,
  manifest: BackupManifest,
): Effect.Effect<readonly string[], BackupError> =>
  attempt("could not compare the databases with the backup", () => {
    const changed: string[] = [];
    const inBackup = new Set<string>();
    for (const file of manifest.files) {
      const live = livePath(roots, file.path);
      if (live === undefined) continue;
      inBackup.add(resolve(live));
      if (!existsSync(live)) continue;
      if (sourceMtime(live) > file.sourceMtimeMs) changed.push(live);
    }
    for (const file of databaseFiles(roots)) {
      if (!inBackup.has(resolve(file.source))) {
        changed.push(`${file.source} (created after the backup)`);
      }
    }
    return changed;
  });

/** Moves a file, across file systems too. */
const moveFile = (from: string, to: string): void => {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as { code?: string }).code !== "EXDEV") throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
};

/** `path` through its symlinks, or just resolved when it does not exist (the caller says so). */
const realOrResolved = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * The backup in `directory` if it is one of this installation's, or the sentence that says
 * why it is not: no readable manifest, or another config folder's. Read before anything
 * about it is shown or asked (release review n6). `directory` is resolved through symlinks,
 * so every spelling of the same folder is the same backup (L3).
 */
export const readBackup = (
  roots: FleetRoots,
  directory: string,
): Effect.Effect<Backup, BackupError> =>
  Effect.gen(function* () {
    const real = realOrResolved(directory);
    const manifest = readManifest(real);
    if (manifest === undefined) {
      return yield* new BackupError({
        reason: `${real} is not a backup: it has no readable ${MANIFEST_FILE}, so nothing was restored`,
      });
    }
    if (manifest.configDir !== resolve(roots.configDir)) {
      return yield* new BackupError({
        reason: `${real} is a backup of ${manifest.configDir}, not of ${resolve(roots.configDir)}, so nothing was restored`,
      });
    }
    return { directory: real, manifest };
  });

/**
 * Puts a backup's databases back. The server must be stopped (the CLI's check).
 *
 * Refused, with nothing moved, when the folder has no manifest or belongs to another
 * installation, or a file it lists is missing. Otherwise every live database the backup
 * holds a copy of — with its `-wal` and `-shm` — is moved into
 * `backups/<time>-before-restore/`, the copies go into place, and `<configDir>/version`
 * becomes the backup's from-version, so the next start of a newer build migrates it again
 * and takes a fresh backup first. A target created after the backup keeps its folder and
 * database: only the databases in the manifest are replaced.
 */
/**
 * Ends every browser session in a restored `control.sqlite` (round "lan"), and says how
 * many there were; `0` for data from before sessions were stored.
 *
 * A restore puts back the backup's password hash and the sessions that were valid under
 * it, which may include a device the operator signed out or locked out since, by signing
 * out or by changing the password. Bringing those back unasked would undo that. The
 * browser in use is signed out by the restore anyway — its session was made after the
 * backup — so ending the rest costs one sign-in.
 */
const endRestoredSessions = (
  file: string,
): Effect.Effect<number, BackupError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'browser_sessions'`;
      if (tables.length === 0) return 0;
      const rows = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM browser_sessions`;
      yield* sql`DELETE FROM browser_sessions`;
      return rows[0]?.count ?? 0;
    }).pipe(Effect.provide(sqliteLayer(file))),
  ).pipe(
    Effect.mapError(
      (error) =>
        new BackupError({
          reason: `restored, but the browser sessions in ${file} could not be ended: ${error instanceof Error ? error.message : String(error)}`,
          cause: error,
        }),
    ),
  );

export const restoreBackup = (input: {
  readonly roots: FleetRoots;
  readonly backupDirectory: string;
  readonly now: Date;
}): Effect.Effect<
  {
    readonly movedAsideTo: string;
    readonly changedSince: readonly string[];
    /** Browser sessions the restored control file held, now ended; `undefined` when it was not restored. */
    readonly sessionsEnded: number | undefined;
  },
  BackupError
> =>
  Effect.gen(function* () {
    const { roots } = input;
    const { directory, manifest } = yield* readBackup(
      roots,
      input.backupDirectory,
    );
    const plan: { readonly copy: string; readonly live: string }[] = [];
    for (const file of manifest.files) {
      const live = livePath(roots, file.path);
      const copy = join(directory, file.path);
      if (live === undefined || relative(directory, copy).startsWith("..")) {
        return yield* new BackupError({
          reason: `${directory}/${MANIFEST_FILE} lists ${file.path}, which is not a database bit keeps, so nothing was restored`,
        });
      }
      if (!existsSync(copy)) {
        return yield* new BackupError({
          reason: `${copy} is missing from the backup, so nothing was restored`,
        });
      }
      plan.push({ copy, live });
    }
    const changedSince = yield* changedSinceBackup(roots, manifest);
    const backups = join(roots.configDir, BACKUPS_DIRECTORY);
    const aside = freshFolder(
      backups,
      `${backupTimestamp(input.now)}-before-restore`,
    );
    yield* attempt(`could not create ${aside}`, () =>
      mkdirSync(aside, { recursive: true, mode: 0o700 }),
    );
    for (const { live } of plan) {
      const under =
        live === join(roots.configDir, CONTROL_FILE)
          ? CONTROL_FILE
          : `${TARGETS_DIRECTORY}/${relative(roots.huntRoot, live)}`;
      for (const suffix of ["", "-wal", "-shm"]) {
        if (!existsSync(`${live}${suffix}`)) continue;
        yield* attempt(`could not move ${live}${suffix} aside`, () =>
          moveFile(`${live}${suffix}`, join(aside, `${under}${suffix}`)),
        );
      }
    }
    for (const { copy, live } of plan) {
      yield* attempt(`could not copy ${copy} to ${live}`, () => {
        mkdirSync(dirname(live), { recursive: true });
        copyFileSync(copy, live);
      });
    }
    const control = join(roots.configDir, CONTROL_FILE);
    const sessionsEnded = plan.some(({ live }) => live === control)
      ? yield* endRestoredSessions(control)
      : undefined;
    // A backup from before any release ran here (`unknown`) leaves no `version` at all:
    // writing the word would mark a source run's folder as a release's (`release.ts`).
    if (manifest.fromVersion === UNKNOWN_VERSION) {
      yield* attempt(
        `could not remove ${join(roots.configDir, VERSION_FILE)}`,
        () => rmSync(join(roots.configDir, VERSION_FILE), { force: true }),
      );
    } else {
      yield* writeRunVersion(roots.configDir, manifest.fromVersion);
    }
    return { movedAsideTo: aside, changedSince, sessionsEnded };
  });

/** The advice a refusal of a newer or foreign data folder ends with, without the backup. */
export const FRESH_FOLDER_ADVICE = "start this server on a fresh data folder";

/**
 * A release's refusal of a database it must not open, with the way back first (release
 * review n4): after a downgrade the newest backup and its `bit restore` line are the
 * advice, and a fresh data folder is the fallback. Without a backup, the sentence as it was.
 */
export const withRestoreAdvice = (
  sentence: string,
  newest: Backup | undefined,
): string => {
  if (newest === undefined) return sentence;
  const { manifest } = newest;
  // A manual backup has no upgrade to name: "before 1.2.0 → 1.2.0" read as if one was due.
  const taken =
    manifest.reason === "manual"
      ? `made by bit backup under ${manifest.version} at ${manifest.createdAt}`
      : `taken by ${manifest.version} before ${manifest.fromVersion} → ${manifest.toVersion}`;
  const restore = `The newest backup is ${newest.directory} (${taken}); \`bit restore ${newest.directory}\` puts it back`;
  const tail = ` — ${FRESH_FOLDER_ADVICE}`;
  return sentence.endsWith(tail)
    ? `${sentence.slice(0, -tail.length)}. ${restore}. Otherwise, ${FRESH_FOLDER_ADVICE}.`
    : `${sentence}. ${restore}.`;
};
