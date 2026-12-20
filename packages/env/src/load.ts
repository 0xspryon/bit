/**
 * Loads the catalogue into a typed settings object, once.
 *
 * Each entry becomes an Effect `Config` for its type (`Config.Port`, `Config.Boolean`, a
 * `Config.schema` over a positive integer, …), read through a `ConfigProvider.fromEnv`
 * over a **snapshot** of the environment taken before any secret is deleted. Empty values
 * read as unset — that is `fromEnv`'s default, and it is what lets `.env.example`'s
 * `NAME=` lines be copied as they are.
 *
 * **An unset variable takes its default. A malformed one stops startup.** Every malformed
 * variable is collected before failing, so an operator with two typos is told about both
 * at once rather than one per restart. The sentence names the variable, the value (never a
 * secret's) and what was expected.
 *
 * **Secrets are deleted from the environment they were read from**, before anything is
 * validated and whether or not loading succeeds: a password is gone from `process.env` by
 * the time a caller could spawn anything. Only the entries a caller asks for are read, so
 * only their secrets are deleted — the Vite config, which asks for two non-secret entries,
 * leaves `BIT_PASSWORD` alone in its own process.
 */
import { isIP } from "node:net";

import { Config, ConfigProvider, Data, Effect, Option, Schema } from "effect";

import {
  CATALOGUE,
  isComputed,
  type ContinuationSetting,
  type DefaultContext,
  type EnvEntry,
  type EnvType,
  type SettingKey,
  type Settings,
} from "./catalogue";
import { parseDsn } from "./dsn";
import { resolveSettingPath } from "./paths";

/**
 * One malformed variable, or one that has no default here and is unset (`missing`).
 * `value` is `undefined` for a secret, which is never echoed, and for a missing one.
 */
export interface EnvironmentProblem {
  readonly name: string;
  readonly value: string | undefined;
  readonly expected: string;
  readonly fallback: string | undefined;
  /** Unset, and nothing to fall back to: `BIT_CONFIG_DIR` from source. */
  readonly missing?: true;
}

/** Startup refused: at least one variable did not read as its type. */
export class EnvironmentError extends Data.TaggedError("EnvironmentError")<{
  readonly problems: readonly EnvironmentProblem[];
}> {
  override get message(): string {
    return renderProblems(this.problems);
  }
}

/** One line per problem, under a sentence saying startup stopped. */
export const renderProblems = (
  problems: readonly EnvironmentProblem[],
): string => {
  const missing = problems.filter((problem) => problem.missing === true);
  const malformed = problems.length - missing.length;
  const count = [
    ...(malformed === 0
      ? []
      : [
          malformed === 1
            ? "an environment variable is malformed"
            : `${String(malformed)} environment variables are malformed`,
        ]),
    ...(missing.length === 0
      ? []
      : [
          missing.length === 1
            ? `${malformed === 0 ? "an environment variable" : "one"} is not set`
            : `${String(missing.length)}${malformed === 0 ? " environment variables" : ""} are not set`,
        ]),
  ].join(" and ");
  return [
    `bit did not start: ${count}.`,
    ...problems.map((problem) => {
      if (problem.missing === true) {
        return `  ${problem.name} is not set: expected ${problem.expected}. Set it.`;
      }
      const value =
        problem.value === undefined
          ? "(secret, not shown)"
          : `'${problem.value}'`;
      // HARNESS has no default value: unset means every driver this build has.
      // CONTINUATION's default is the state "unset" itself, so naming it adds nothing.
      const fix =
        problem.name === "HARNESS"
          ? "Fix the value, or unset it to allow every harness."
          : problem.fallback === undefined || problem.fallback === "unset"
            ? "Fix the value or unset it."
            : `Fix the value, or unset it for the default (${problem.fallback}).`;
      return `  ${problem.name}=${value}: expected ${problem.expected}. ${fix}`;
    }),
  ].join("\n");
};

/** What a value of each type has to look like, in the words the refusal uses. */
export const expectedOf = (type: EnvType): string => {
  switch (type.kind) {
    case "string":
      return "any text";
    case "path":
      return "a path";
    case "port":
      return "a port number from 1 to 65535";
    case "address":
      return "an IP address to listen on, such as 0.0.0.0 (every interface) or 192.168.1.20; not a host name";
    case "positiveInteger":
      return "a positive whole number";
    case "flag":
      return "a flag: 1/0, on/off, true/false, yes/no or y/n";
    case "dsn":
      return "a DSN with a key and a project id, such as https://<key>@<host>/<project id>";
    case "enumList":
      return `a comma-separated list of ${type.choices.join(", ")}`;
    case "continuation":
      return "on/1 or off/0";
  }
};

const CONTINUATION_VALUES = ["0", "1", "on", "off"] as const;

const configOf = (entry: EnvEntry<unknown>): Config.Config<unknown> => {
  const name = entry.name;
  const type = entry.type;
  switch (type.kind) {
    case "string":
      return Config.String(name);
    case "path":
      return Config.schema(Schema.Trim.check(Schema.isNonEmpty()), name);
    case "port":
      return Config.Port(name);
    case "address":
      return Config.schema(
        Schema.Trim.check(
          Schema.makeFilter(
            (raw: string) => isIP(raw) !== 0 || "not an IP address",
          ),
        ),
        name,
      );
    case "positiveInteger":
      return Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), name);
    case "flag":
      return Config.Boolean(name);
    case "dsn":
      return Config.schema(
        Schema.Trim.check(
          Schema.makeFilter(
            (raw: string) => parseDsn(raw) !== undefined || "not a DSN",
          ),
        ),
        name,
      );
    case "enumList":
      return Config.schema(
        Schema.String.check(
          Schema.makeFilter((raw: string) => {
            const unknown = splitList(raw).filter(
              (item) => !type.choices.includes(item),
            );
            return (
              unknown.length === 0 || `not one of ${type.choices.join(", ")}`
            );
          }),
        ),
        name,
      ).pipe(Config.map(splitList));
    case "continuation":
      return Config.schema(Schema.Literals(CONTINUATION_VALUES), name).pipe(
        Config.map((raw): ContinuationSetting =>
          raw === "1" || raw === "on" ? "on" : "off",
        ),
      );
  }
};

/** A comma-separated list, trimmed, empties dropped and duplicates kept in first place. */
const splitList = (raw: string): readonly string[] => {
  const items: string[] = [];
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    if (trimmed !== "" && !items.includes(trimmed)) items.push(trimmed);
  }
  return items;
};

export interface LoadOptions {
  /**
   * The environment to read, and to delete secrets from. `process.env` unless a test
   * passes its own record.
   */
  readonly environment?: Record<string, string | undefined>;
  /** For computed defaults. `process.cwd()` unless given. */
  readonly cwd?: string;
  /**
   * Whether this process is a released build (`apps/server/src/release.ts`). Only a
   * released build may default `BIT_CONFIG_DIR` to `~/.bit`; from source an unset one is
   * refused. `false` unless given, so nothing but the release can reach `~/.bit`.
   */
  readonly released?: boolean;
}

/** Every key, in catalogue order. */
export const ALL_KEYS = Object.keys(CATALOGUE) as readonly SettingKey[];

/**
 * Loads the named entries. Fails with {@link EnvironmentError} listing every malformed one.
 */
export const loadSettings = <const K extends SettingKey>(
  keys: readonly K[],
  options: LoadOptions = {},
): Effect.Effect<Settings<K>, EnvironmentError> =>
  Effect.gen(function* () {
    const environment = options.environment ?? process.env;
    const base = {
      cwd: options.cwd ?? process.cwd(),
      home: nonEmpty(environment["HOME"]),
      released: options.released ?? false,
    };

    // `BIT_CONFIG_DIR` is read whenever `HUNT_ROOT` is, because `HUNT_ROOT`'s default is
    // under it; it is resolved first so that default can see it.
    const needsConfigDir = keys.some(
      (key) => key === "configDir" || key === "huntRoot",
    );
    const read: readonly SettingKey[] =
      needsConfigDir && !keys.includes("configDir" as K)
        ? ["configDir", ...keys]
        : keys;

    // The snapshot first, then the deletion, then the reading: a secret is out of the
    // environment before anything else here can fail.
    const snapshot: Record<string, string> = {};
    for (const key of read) {
      const name = CATALOGUE[key].name;
      const value = environment[name];
      if (value !== undefined) snapshot[name] = value;
    }
    for (const key of keys) {
      const entry: EnvEntry<unknown> = CATALOGUE[key];
      if (entry.secret) delete environment[entry.name];
    }

    const provider = ConfigProvider.fromEnv({ env: snapshot });
    const settings: Record<string, unknown> = {};
    const problems: EnvironmentProblem[] = [];
    const readOne = (key: SettingKey, context: DefaultContext) =>
      Effect.gen(function* () {
        const entry: EnvEntry<unknown> = CATALOGUE[key];
        const result = yield* Effect.result(
          Config.option(configOf(entry)).parse(provider),
        );
        if (result._tag === "Failure") {
          return {
            _tag: "problem" as const,
            problem: {
              name: entry.name,
              value: entry.secret ? undefined : snapshot[entry.name],
              expected: expectedFor(entry, snapshot[entry.name]),
              fallback: shownDefault(entry),
            },
          };
        }
        const set = Option.isSome(result.success);
        const value = set ? result.success.value : defaultValue(entry, context);
        if (set || value !== undefined || !isComputed(entry.default)) {
          if (entry.type.kind !== "path" || typeof value !== "string") {
            return { _tag: "value" as const, value };
          }
          // One folder whoever reads it (`paths.ts`): `BIT_CONFIG_DIR` against the working
          // directory, every other path against `BIT_CONFIG_DIR`.
          const resolved = resolveSettingPath(value, {
            base: context.configDir ?? context.cwd,
            home: context.home,
          });
          if (resolved !== undefined) {
            return { _tag: "value" as const, value: resolved };
          }
          return {
            _tag: "problem" as const,
            problem: {
              name: entry.name,
              value: snapshot[entry.name],
              expected: "a path; a leading ~ needs HOME to be set",
              fallback: shownDefault(entry),
            },
          };
        }
        return {
          _tag: "missing" as const,
          problem: {
            name: entry.name,
            value: undefined,
            expected: entry.default.whenMissing ?? expectedOf(entry.type),
            fallback: undefined,
            missing: true as const,
          },
        };
      });

    let configDir: string | undefined;
    // Whether `BIT_CONFIG_DIR` is already reported: `HUNT_ROOT` then adds no second
    // problem for the same cause.
    let configDirReported = false;
    if (needsConfigDir) {
      const outcome = yield* readOne("configDir", {
        ...base,
        configDir: undefined,
      });
      if (outcome._tag === "value") {
        configDir = outcome.value as string;
      } else if (
        keys.includes("configDir" as K) ||
        nonEmpty(environment[CATALOGUE.huntRoot.name]) === undefined
      ) {
        // Reported when it was asked for, or when `HUNT_ROOT` needs its default: a set
        // `HUNT_ROOT` asked for on its own does not need it.
        problems.push(outcome.problem);
        configDirReported = true;
      }
    }
    const context: DefaultContext = { ...base, configDir };

    for (const key of keys) {
      const entry: EnvEntry<unknown> = CATALOGUE[key];
      if (
        entry.ignoredWhenSet !== undefined &&
        nonEmpty(environment[entry.ignoredWhenSet]) !== undefined
      ) {
        settings[key] = undefined;
        continue;
      }
      if (key === "configDir") {
        if (configDir !== undefined) settings[key] = configDir;
        continue;
      }
      const outcome = yield* readOne(key, context);
      if (outcome._tag === "value") {
        settings[key] = outcome.value;
        continue;
      }
      if (outcome._tag === "missing" && configDirReported) continue;
      problems.push(outcome.problem);
    }
    if (problems.length > 0) {
      return yield* new EnvironmentError({ problems });
    }
    return settings as Settings<K>;
  });

/** A variable that was set but not read, because the one it gives way to is set. */
export interface IgnoredSetting {
  readonly name: string;
  /** What it was set to; absent for a secret. */
  readonly value: string | undefined;
  /** The variable whose being set made this one ignored. */
  readonly because: string;
}

/**
 * The named entries that are set but not read, because their `ignoredWhenSet` variable is
 * set ({@link EnvEntry.ignoredWhenSet}): what a startup line says it ignored. Reads only.
 */
export const ignoredSettings = (
  keys: readonly SettingKey[],
  options: Pick<LoadOptions, "environment"> = {},
): readonly IgnoredSetting[] => {
  const environment = options.environment ?? process.env;
  return keys.flatMap((key) => {
    const entry: EnvEntry<unknown> = CATALOGUE[key];
    const value = environment[entry.name];
    // An empty value is unset, as `load` reads it: there is nothing to have ignored.
    if (
      entry.ignoredWhenSet === undefined ||
      value === undefined ||
      nonEmpty(value) === undefined ||
      nonEmpty(environment[entry.ignoredWhenSet]) === undefined
    )
      return [];
    return [
      {
        name: entry.name,
        value: entry.secret ? undefined : value,
        because: entry.ignoredWhenSet,
      },
    ];
  });
};

/**
 * {@link expectedOf}, plus the entries of a list that are not choices: "'claude-cod' is not
 * one" says which part of `HARNESS=claude-code,claude-cod` to fix.
 */
const expectedFor = (
  entry: EnvEntry<unknown>,
  raw: string | undefined,
): string => {
  const type = entry.type;
  if (type.kind !== "enumList" || raw === undefined) return expectedOf(type);
  const unknown = splitList(raw).filter((item) => !type.choices.includes(item));
  const retired = unknown.flatMap((item) => {
    const sentence = type.retired?.[item];
    return sentence === undefined ? [] : [sentence];
  });
  return unknown.length === 0
    ? expectedOf(type)
    : `${expectedOf(type)} (${unknown.map((item) => `'${item}'`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not)${retired.length === 0 ? "" : `. ${retired.join(". ")}`}`;
};

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

const defaultValue = (
  entry: EnvEntry<unknown>,
  context: DefaultContext,
): unknown => {
  const fallback: unknown = entry.default;
  return isComputed(fallback) ? fallback.compute(context) : fallback;
};

/** How a default reads in a sentence, or `undefined` when an entry has none. */
export const shownDefault = (entry: EnvEntry<unknown>): string | undefined => {
  const fallback: unknown = entry.default;
  if (fallback === undefined) return undefined;
  if (isComputed(fallback)) return fallback.shown;
  if (typeof fallback === "boolean") return fallback ? "1" : "0";
  if (Array.isArray(fallback)) return fallback.join(",");
  return String(fallback);
};

/** {@link loadSettings}, run now. Throws {@link EnvironmentError}. */
export const loadSettingsSync = <const K extends SettingKey>(
  keys: readonly K[],
  options: LoadOptions = {},
): Settings<K> => Effect.runSync(loadSettings(keys, options));

/**
 * {@link loadSettingsSync} for a process's entry point: a malformed variable is printed to
 * stderr and the process exits `1`, with no stack trace in the way of the sentence.
 */
export const settingsOrExit = <const K extends SettingKey>(
  keys: readonly K[],
  options: LoadOptions = {},
): Settings<K> => {
  const result = Effect.runSync(Effect.result(loadSettings(keys, options)));
  if (result._tag === "Success") return result.success;
  console.error(result.failure.message);
  process.exit(1);
};
