/**
 * What a released build knows about itself (release design §1, §5).
 *
 * The release script (`scripts/release.ts`) bundles the server with
 * `--define __BIT_RELEASE_VERSION__='"<version>"'`, so in a release this module's
 * {@link RELEASE_VERSION} is that version. **From source the identifier is never defined**,
 * and `typeof` of an undeclared global is `"undefined"` rather than a `ReferenceError`, so a
 * source run reads `undefined`. That one fact is what tells the loader it may fall back to
 * `~/.bit` (`@bit/env`'s `BIT_CONFIG_DIR`): nothing but a release can.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

declare const __BIT_RELEASE_VERSION__: string | undefined;

/** The version a release was stamped with; `undefined` when bit runs from source. */
export const RELEASE_VERSION: string | undefined =
  typeof __BIT_RELEASE_VERSION__ === "string"
    ? __BIT_RELEASE_VERSION__
    : undefined;

/**
 * The exit status that tells the service not to restart (`RestartPreventExitStatus=3`): a
 * control database that cannot migrate, or a backup that could not be taken before a due
 * migration. Restarting into either would only fail again, and a restart loop is what the
 * one-backup-per-version rule guards against.
 */
export const FINAL_EXIT_STATUS = 3;

/**
 * Where a released build writes the password it generated on its first boot, under
 * `BIT_CONFIG_DIR`, mode `0600`, so it does not sit in the journal. `bit start` prints it
 * once and deletes the file.
 */
export const FIRST_PASSWORD_FILE = "first-password";

/**
 * Where `bit start` hands the server password over, under `BIT_CONFIG_DIR`, mode `0600`,
 * rather than as a unit variable systemd would keep (`apps/cli/src/passwordHandoff.ts`).
 * `bit serve` reads it into the server's environment; the server deletes it **once the
 * hash is stored** (`ensureServerPassword`), so a start that fails before that leaves it.
 */
export const PASSWORD_HANDOFF_FILE = "password-to-store";

/**
 * `<BIT_CONFIG_DIR>/version`: the version that last ran here. Only a released build writes
 * it (after its fleet migrated) and a restore of a release's backup; `persistence/backups.ts`
 * reads it to decide which backups are due.
 */
export const VERSION_FILE = "version";

/**
 * From source, the sentence refusing a config folder an installed bit owns, or `undefined`
 * (release review L8). A folder that holds {@link VERSION_FILE} is a release's: a source run
 * there — an exported `BIT_CONFIG_DIR=~/.bit` reaching a test, `bun run dev` or a script —
 * would open the operator's real data with a build that has no version, takes no backup
 * before migrating, and may carry a migration no release has. A released build is never
 * refused: the folder is its own.
 *
 * Hardening beyond the design, which accepted the risk: the operator may drop it.
 */
export const sourceRunRefusal = (
  configDir: string,
  released: boolean = RELEASE_VERSION !== undefined,
): string | undefined =>
  released || !existsSync(join(configDir, VERSION_FILE))
    ? undefined
    : `${configDir} belongs to an installed bit: it holds ${join(configDir, VERSION_FILE)}, which only a released bit writes, and bit run from source never opens a release's data. Point BIT_CONFIG_DIR (or --config-dir) at another folder.`;

/**
 * Where the package puts the web build: `dist/web/`, next to the bundled `main.js`. In a
 * source run this resolves to `apps/server/src/web`, which does not exist, so nothing is
 * served and Vite serves the app as before.
 */
export const WEB_APP_DIRECTORY = join(dirname(import.meta.path), "web");
