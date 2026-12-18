/**
 * How bit reads a path it was given (release review M1).
 *
 * A path setting means **one folder, whoever reads it**. The released server runs as a
 * service whose working directory is its config folder, while `bit backup` or `bit restore`
 * runs in whatever folder the operator's shell is in; a relative `HUNT_ROOT=targets` in
 * `bit.env` used to name a different folder for each, so a backup from another folder found
 * no target and a restore wrote target files under the shell's folder. So the loader
 * (`load.ts`) resolves every path-typed entry here, and the CLI resolves `--config-dir`
 * here too:
 *
 * - `~` and a leading `~/` are the home folder, as a shell would have expanded them — a
 *   quoted `"~/x"` in `bit.env` or `--config-dir=~/x` reaches bit unexpanded;
 * - an absolute path is itself, normalised (`/a/./b/` is `/a/b`);
 * - anything else is relative to `base`: `BIT_CONFIG_DIR` for the settings that live in
 *   `bit.env`, the working directory for `BIT_CONFIG_DIR` itself, which names the folder
 *   `bit.env` is in.
 *
 * `~user/x` is not expanded: it is a relative path like any other name.
 */
import { isAbsolute, join, resolve } from "node:path";

/**
 * The absolute path `value` names, or `undefined` when it starts with `~` and there is no
 * home folder to expand it against.
 */
export const resolveSettingPath = (
  value: string,
  options: { readonly base: string; readonly home: string | undefined },
): string | undefined => {
  if (value === "~" || value.startsWith("~/")) {
    if (options.home === undefined || options.home === "") return undefined;
    return resolve(join(options.home, value.slice(1)));
  }
  return isAbsolute(value) ? resolve(value) : resolve(options.base, value);
};
