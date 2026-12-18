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
 * Where the package puts the web build: `dist/web/`, next to the bundled `main.js`. In a
 * source run this resolves to `apps/server/src/web`, which does not exist, so nothing is
 * served and Vite serves the app as before.
 */
export const WEB_APP_DIRECTORY = join(dirname(import.meta.path), "web");
