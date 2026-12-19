/**
 * `<BIT_CONFIG_DIR>/bit.env`: the release's settings (release design §3).
 *
 * bit's own variables — every name in `@bit/env`'s catalogue — come **only** from this file
 * and the defaults, never from the shell `bit start` runs in, so a stray `PORT` exported
 * for another tool cannot move the release. The two exceptions are `BIT_CONFIG_DIR` (which
 * names the installation, and so the file) and `BIT_PASSWORD` on `start`/`upgrade`
 * (`environment.ts`).
 *
 * The format is the one an operator would write by hand: `NAME=VALUE` lines, `#` comments
 * and blank lines skipped, one pair of matching quotes around a value stripped. Anything
 * else is refused with its line number rather than guessed at: a typo'd line that was
 * silently dropped would leave the operator wondering why the setting did nothing.
 */
import { renderEnvExample } from "@bit/env";

/** The file's name inside the config folder. */
export const BIT_ENV_FILE = "bit.env";

export type ParsedBitEnv =
  { readonly values: Record<string, string> } | { readonly error: string };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Reads `bit.env`'s text. A later line for the same name wins, as in a shell. */
export const parseBitEnv = (text: string): ParsedBitEnv => {
  const values: Record<string, string> = {};
  const lines = text.split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    const name = equals === -1 ? line : line.slice(0, equals).trim();
    if (equals === -1 || !NAME.test(name)) {
      return {
        error: `bit.env line ${String(index + 1)} is not NAME=VALUE: ${line}`,
      };
    }
    let value = line.slice(equals + 1).trim();
    const first = value[0];
    if (
      value.length >= 2 &&
      (first === '"' || first === "'") &&
      value.endsWith(first)
    ) {
      value = value.slice(1, -1);
    } else if (first === '"' || first === "'") {
      return {
        error: `bit.env line ${String(index + 1)} opens a quote it does not close: ${line}`,
      };
    }
    values[name] = value;
  }
  return { values };
};

/**
 * The 1-based number of the line that sets `name` (the last one: it wins), or `undefined`
 * when no line does. For a refusal that names the line to fix (fus review n5).
 */
export const lineSetting = (text: string, name: string): number | undefined => {
  let found: number | undefined;
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals !== -1 && line.slice(0, equals).trim() === name) {
      found = index + 1;
    }
  }
  return found;
};

/**
 * The commented template `bit start` writes on first start: every variable from the
 * catalogue, the same text as the repository's `.env.example`, under a header saying what
 * this file is.
 */
export const bitEnvTemplate = (): string =>
  [
    "# bit's settings for this installation, read by `bit start` and `bit serve`.",
    "#",
    "# NAME=VALUE lines; # starts a comment. bit's own variables (below) are taken from",
    "# this file only, never from the shell bit start runs in — except BIT_PASSWORD, which",
    "# `BIT_PASSWORD=… bit start` may also set. Everything else (PATH, harness logins) comes",
    "# from that shell. Uncomment a line to change a setting, then `bit stop && bit start`.",
    "#",
    renderEnvExample(),
  ].join("\n");
