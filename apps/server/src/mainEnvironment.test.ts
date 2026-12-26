/**
 * `@bit/env`'s catalogue is the only list of bit's environment variables, and everything
 * that used to keep its own copy is held to it.
 *
 * **Why this exists.** The list used to be kept by hand in three places — the reads in
 * `main.ts`, `agentEnvironment.ts`'s scrub list and `turbo.json`'s `dev.passThroughEnv` —
 * and the gaps between them were invisible to every other test. `turbo.json` runs with
 * `envMode: strict`, so a task sees only the variables named in its `passThroughEnv`:
 * `GOAL_BRIEFING_MAX_CHARS` and `PLANNER_ROUND_BUDGET` were added to `main.ts` in slices 6
 * and 7 and to that list in neither, so setting either one under `bun run dev` silently had
 * no effect. Nothing failed: the server booted, logged the default, and was wrong about why.
 *
 * Now the scrub list is *derived* from the catalogue, and the two things that cannot import
 * TypeScript are checked against it here:
 *
 * - `turbo.json`'s `dev.passThroughEnv` **equals** the catalogue's names.
 * - **No source outside `packages/env` reads `process.env` for a catalogue name.** A read
 *   somewhere else would be a second parser with its own default and its own idea of what a
 *   malformed value means, which is exactly what the catalogue replaced. The enumeration is
 *   over the server's modules (spikes and tests included), the web app's source and tests,
 *   its Vite config and the contracts package, so a read added tomorrow is found with no
 *   edit to this file.
 * - **Every other named read** in the server's and the web app's own code is listed in
 *   {@link KEPT_READS} with its reason. Tests are exempt from that list (a suite's own
 *   environment is the suite's business) but not from the rule above.
 * - **No indirect read** (`process.env[someConstant]`) in the server's or the web app's own
 *   code, because the enumeration cannot see one: `BIT_PASSWORD` was read that way, and the
 *   test this replaced had to assert it by name for that reason.
 *
 * It reads files as text on purpose. Importing a module would start a server or open a
 * database, and `turbo.json` is configuration with no module to import. Every path is
 * resolved from `import.meta.dir` so the test does not depend on the working directory.
 *
 * ## Why it walks the whole server and not only `main.ts`
 *
 * It once read `main.ts` alone, which is the composition root and *nearly* the only place
 * this process reads its environment — and the exception is the one that proves the point.
 * `policy/claudeCodeGate.ts` read `CLAUDE_CONFIG_DIR` (until the policy gate was removed,
 * 2026-11-06), which is absent from `passThroughEnv` and was therefore invisible to exactly
 * the test written to make that class of gap visible. A variable read in an imported module
 * is as unreachable under `bun run dev` as one read in `main.ts`, so the enumeration is over
 * the modules rather than over one file, and what the test guarantees matches what its name
 * claims. The same reasoning is why the web app and the contracts package are walked too.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  ALL_KEYS,
  BIT_ONLY_NAMES,
  ENV_NAMES,
  HARNESS_CHOICES,
  SECRET_NAMES,
} from "@bit/env";

import {
  BIT_ENVIRONMENT,
  PROXY_MCP_ENVIRONMENT,
  agentEnvironment,
} from "./harness/agentEnvironment";
import { piEnvironment } from "./harness/piClient";
import { KNOWN_DRIVERS } from "./run/model";

/** `apps/server/src` → the repository root. */
const repositoryRoot = join(import.meta.dir, "..", "..", "..");

interface Source {
  /** Repository-relative, so a failure says where. */
  readonly path: string;
  readonly text: string;
  readonly isTest: boolean;
  /** A hand-run proof under `apps/server/src/spike/`, never started by `bun run dev`. */
  readonly isSpike: boolean;
}

const SOURCE_EXTENSIONS = [".ts", ".js", ".svelte"];

/**
 * Every source file under the given roots (a file root is taken as is), with
 * `node_modules` and generated output left out.
 */
const sourcesUnder = (roots: readonly string[]): readonly Source[] => {
  const found: Source[] = [];
  const add = (path: string): void => {
    const relative = path.slice(repositoryRoot.length + 1);
    found.push({
      path: relative,
      text: readFileSync(path, "utf8"),
      isTest: /\.test\.ts$/.test(path) || relative.startsWith("apps/web/test/"),
      isSpike: relative.startsWith("apps/server/src/spike/"),
    });
  };
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".svelte-kit" ||
          entry.name === "build" ||
          entry.name === "dist"
        ) {
          continue;
        }
        walk(path);
        continue;
      }
      if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension)))
        add(path);
    }
  };
  for (const root of roots) {
    const absolute = join(repositoryRoot, root);
    if (SOURCE_EXTENSIONS.some((extension) => root.endsWith(extension)))
      add(absolute);
    else walk(absolute);
  }
  return found;
};

/** Everything that could read bit's environment, outside `packages/env`. */
const sources = (): readonly Source[] =>
  sourcesUnder([
    "apps/server/src",
    "apps/web/src",
    "apps/web/test",
    "apps/web/vite.config.ts",
    "packages/contracts/src",
  ]);

/**
 * Every variable name one source reads by literal name.
 *
 * Both syntaxes, and `Bun.env` and `import.meta.env` beside `process.env`: they are the
 * same environment under other names, and a reader who used one would not expect a
 * different answer.
 */
const namedReads = (text: string): readonly string[] => {
  const found = new Set<string>();
  const patterns = [
    /(?:process\.env|Bun\.env|import\.meta\.env)\[\s*["'`]([A-Za-z0-9_]+)["'`]\s*\]/g,
    /(?:process\.env|Bun\.env|import\.meta\.env)\.([A-Za-z0-9_]+)\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (name !== undefined) found.add(name);
    }
  }
  return [...found];
};

/** `process.env[x]` with anything but a literal for `x`. */
const indirectReads = (text: string): readonly string[] =>
  [...text.matchAll(/(?:process|Bun)\.env\[\s*([^\]"'`\s][^\]]*)\]/g)].map(
    (match) => match[1] ?? "",
  );

/**
 * The argument text of every call to `callee` (and `calleeSync`) in `text`, up to its
 * matching parenthesis. Good enough for source this repository formats with Prettier; a
 * string holding an unbalanced parenthesis would cut an argument list short, which makes
 * the check below stricter, not looser.
 */
const callArguments = (text: string, callee: string): readonly string[] => {
  const found: string[] = [];
  const pattern = new RegExp(
    `${callee.replace(".", "\\.")}(?:Sync)?\\s*\\(`,
    "g",
  );
  for (const match of text.matchAll(pattern)) {
    let depth = 1;
    let index = match.index + match[0].length;
    const start = index;
    while (index < text.length && depth > 0) {
      const character = text[index];
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      index += 1;
    }
    found.push(text.slice(start, index - 1));
  }
  return found;
};

/**
 * Named reads outside the catalogue that stay where they are, with the reason.
 *
 * Written down by name so an exception is a decision rather than something left out of a
 * list, which looks exactly like forgetting.
 */
const KEPT_READS: Readonly<Record<string, string>> = {
  RECORDER_DSN:
    "errors/fixtures/uncaught.ts only: a child process reporting.test.ts starts, pointed at that test's envelope recorder; never read by the server bun run dev starts",
  BIT_SPIKE_ZAI_CONFIG:
    "spike/ccInstancesProbe.ts only: a hand-run probe's z.ai config folder, never read by the server bun run dev starts",
  BIT_MCP_TOKEN:
    "spike/piBuiltinMcp.extension.ts and spike/piBitTools.extension.ts only: hand-run Pi spikes' bearer, never read by the server bun run dev starts",
  PROBE_PROMPT_FILE:
    "spike/skillsProbe.ts only: the file its Pi probe extension writes the system prompt to, set by the probe on the Pi it starts, never read by the server bun run dev starts",
  BIT_MCP_SERVER:
    "spike/piBuiltinMcp.extension.ts only: a hand-run Pi spike's MCP endpoint, never read by the server bun run dev starts",
  BIT_MCP_PREFIX:
    "spike/piBitTools.extension.ts only: a hand-run Pi spike's tool prefix, never read by the server bun run dev starts",
  // Pi's extension is loaded by Pi, in Pi's process: what it reads is what `piClient.ts`
  // set on the Pi it started, never an operator's setting, and it deletes each once read.
  BIT_MCP_URL:
    "harness/piBitTools.extension.ts only: runs inside Pi, and reads the MCP endpoint piClient.ts handed that Pi",
  BIT_MCP_TOKEN_FD:
    "harness/piBitTools.extension.ts only: runs inside Pi, and reads which fd piClient.ts put the session's bearer on",
  CLAUDE_CONFIG_DIR:
    "harness/claudeTranscriptFile.ts only: where the stock Claude Code instance's CLI and the SDK's in-process readers keep transcripts, read by the SDK's own rule (the server's own value, else ~/.claude)",
  BIT_QUESTION_KEY:
    "harness/piBitTools.extension.ts only: runs inside Pi, and reads the question dialog key piClient.ts handed that Pi",
  BIT_PI_CONFINE:
    "harness/piBitTools.extension.ts only: runs inside Pi, and reads whether piClient.ts started that Pi as a confined role, and the folders its read may reach (Follow-ups H)",
  PROBE_ENV:
    "spike/toolCallLimitProbe.ts only: extra variables a hand-run probe gives the Claude Code CLI it starts (findings loop F4), never read by the server bun run dev starts",
  PROBE_SERVER_TIMEOUT:
    "spike/toolCallLimitProbe.ts only: the per-server MCP timeout a hand-run probe registers its slow server with (findings loop F4), never read by the server bun run dev starts",
};

const turboConfig = JSON.parse(
  readFileSync(join(repositoryRoot, "turbo.json"), "utf8"),
) as {
  readonly tasks: Record<
    string,
    { readonly passThroughEnv?: readonly string[] }
  >;
};

describe("the catalogue is the only list of bit's variables", () => {
  test("the enumeration is not vacuous, so a passing assertion means something", () => {
    // A guard on the guard: if the walk or the patterns stop matching, every assertion
    // below would pass over an empty list.
    const all = sources();
    expect(
      all.filter((source) => source.path.startsWith("apps/server/")).length,
    ).toBeGreaterThan(20);
    expect(all.some((source) => source.path.startsWith("apps/web/src/"))).toBe(
      true,
    );
    expect(
      all.some((source) => source.path === "apps/web/vite.config.ts"),
    ).toBe(true);
    // Assembled, so this file's own source holds no read for the rule below to find.
    const env = ["process", "env"].join(".");
    const bunEnv = ["Bun", "env"].join(".");
    expect(namedReads(`${env}["HUNT_ROOT"]; ${bunEnv}.PORT`)).toEqual([
      "HUNT_ROOT",
      "PORT",
    ]);
    expect(indirectReads(`${env}[PASSWORD_ENV_VAR]`)).toEqual([
      "PASSWORD_ENV_VAR",
    ]);
    // A spike still reads by name, so the patterns are seen to match real source.
    expect(
      all.some((source) =>
        namedReads(source.text).includes("BIT_SPIKE_ZAI_CONFIG"),
      ),
    ).toBe(true);
  });

  test("dev's passThroughEnv is exactly the catalogue's names", () => {
    // `turbo.json` cannot import TypeScript. A name missing here is silently dropped
    // under `bun run dev`; a name here and not in the catalogue is one nothing reads.
    expect(turboConfig.tasks["dev"]?.passThroughEnv).toEqual(ENV_NAMES);
  });

  test("no source outside packages/env reads a catalogue name", () => {
    const offending = sources().flatMap((source) =>
      namedReads(source.text)
        .filter((name) => ENV_NAMES.includes(name))
        .map((name) => `${name} (${source.path})`),
    );
    // On failure: read it through `@bit/env` (`settingsOrExit([...])`), not here.
    expect(offending).toEqual([]);
  });

  test("every setting the server loads is used by its composition root", () => {
    // A setting read and never handed on parses, is documented, and does nothing.
    // `serverUrl` is the web dev server's, which finds bit by it.
    const main = readFileSync(join(import.meta.dir, "main.ts"), "utf8");
    expect(
      ALL_KEYS.filter((key) => !new RegExp(`SETTINGS\\.${key}\\b`).test(main)),
    ).toEqual(["serverUrl"]);
  });

  test("every other named read in the server's and the web app's code is kept with a reason", () => {
    const unaccounted = sources()
      .filter((source) => !source.isTest)
      .flatMap((source) =>
        namedReads(source.text)
          .filter(
            (name) =>
              !ENV_NAMES.includes(name) && KEPT_READS[name] === undefined,
          )
          .map((name) => `${name} (${source.path})`),
      );
    expect(unaccounted).toEqual([]);
    for (const [name, reason] of Object.entries(KEPT_READS)) {
      expect(reason.length, `${name} is kept with no reason`).toBeGreaterThan(
        20,
      );
      expect(ENV_NAMES.includes(name), `${name} is in the catalogue`).toBe(
        false,
      );
    }
  });

  test("nothing in the server's or the web app's own code reads the environment indirectly", () => {
    const indirect = sources()
      .filter((source) => !source.isTest && !source.isSpike)
      .flatMap((source) =>
        indirectReads(source.text).map(
          (expression) => `process.env[${expression}] (${source.path})`,
        ),
      );
    expect(indirect).toEqual([]);
  });

  test("every Bun.spawn in the server's own code passes an explicit env", () => {
    /*
     * Measured on Bun 1.4.3: `Bun.spawn`/`Bun.spawnSync` without `env` hand the child the
     * environment this process *started* with, so `@bit/env`'s deletion of `BIT_PASSWORD`
     * does not reach it (a child spawned that way from the running server had the
     * password in `/proc/<pid>/environ`). With `env` — `process.env`, or a scrubbed or
     * allowlisted record — it does. `node:child_process` honours the deletion either way.
     */
    const spawnCall = ["Bun", "spawn"].join(".");
    const calls = sources()
      .filter((source) => !source.isTest && !source.isSpike)
      .flatMap((source) =>
        callArguments(source.text, spawnCall).map((args) => ({
          where: source.path,
          args,
        })),
      );
    // Not vacuous: `claudeHistory.ts` and `ownedProcesses.ts` both spawn this way.
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(
      calls
        .filter((call) => !/\benv\s*[:,}]/.test(call.args))
        .map((call) => call.where),
    ).toEqual([]);
  });

  test("no server code reaches Bun's spawn by another name", () => {
    /*
     * The test above reads `Bun.spawn(` / `Bun.spawnSync(` as text, so the same call made
     * through `import { spawnSync } from "bun"` or `const { spawn } = Bun` would slip past
     * it — and hand its child the startup environment, password included (slice 1
     * review, 2026-11-08). Server code spawns through `Bun.spawn*` written out, where the
     * test above can see whether it passes `env`, or through `node:child_process`.
     */
    const viaImport =
      /\bimport\s*\{[^}]*\bspawn(?:Sync)?\b[^}]*\}\s*from\s*["']bun["']/;
    const viaDestructure = /\{[^}]*\bspawn(?:Sync)?\b[^}]*\}\s*=\s*Bun\b/;
    const viaNamespace = /\bimport\s+\*\s+as\s+\w+\s+from\s*["']bun["']/;
    const offenders = sources()
      .filter((source) => !source.isTest && !source.isSpike)
      .filter((source) => source.path.startsWith("apps/server/src/"))
      .filter(
        (source) =>
          viaImport.test(source.text) ||
          viaDestructure.test(source.text) ||
          viaNamespace.test(source.text),
      )
      .map((source) => source.path);
    expect(offenders).toEqual([]);
    // The patterns catch what they claim to.
    expect(viaImport.test(`import { spawnSync as s2 } from "bun";`)).toBe(true);
    expect(viaDestructure.test(`const { spawn } = Bun;`)).toBe(true);
    expect(viaNamespace.test(`import * as B from "bun";`)).toBe(true);
  });

  test("HARNESS accepts exactly the drivers this build has, and 0", () => {
    expect<readonly string[]>(HARNESS_CHOICES).toEqual([...KNOWN_DRIVERS, "0"]);
  });
});

describe("an agent is not handed bit's own settings (final review, 2026-11-06)", () => {
  /** Every catalogue name set, beside the operator's own variables. */
  const inherited = (): Record<string, string> => ({
    ...Object.fromEntries(ENV_NAMES.map((name) => [name, `bit-${name}`])),
    HOME: "/home/operator",
    PATH: "/usr/bin",
    ANTHROPIC_API_KEY: "operator-key",
    CLAUDE_CONFIG_DIR: "/home/operator/.claude",
    CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
  });

  test("the Claude Code scrub list is the catalogue's bitOnly names", () => {
    expect(BIT_ENVIRONMENT).toEqual(BIT_ONLY_NAMES);
    // Every entry is bit's own today, and the password among them.
    expect(BIT_ENVIRONMENT).toEqual(ENV_NAMES);
    for (const name of SECRET_NAMES) expect(BIT_ENVIRONMENT).toContain(name);
  });

  test("a Claude Code CLI's environment holds none of the catalogue's names", () => {
    const scrubbed = agentEnvironment(inherited());
    expect(ENV_NAMES.filter((name) => name in scrubbed)).toEqual([]);
    // And the operator's are kept, which is why this is a denylist. The one name bit adds
    // is the proxy MCP's (F4 review 1, L2), tested below.
    expect(Object.keys(scrubbed).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CAIDO_ALLOW_SENSITIVE_HEADERS",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CONFIG_DIR",
      "HOME",
      "PATH",
    ]);
    expect(scrubbed["ANTHROPIC_API_KEY"]).toBe("operator-key");
  });

  test("every agent's environment tells the proxy MCP to show session headers — a worker's and a triager's alike, on Claude Code and on Pi (F4 review 1, L2)", () => {
    // One setting, and the one the decision names.
    expect(PROXY_MCP_ENVIRONMENT).toEqual({
      CAIDO_ALLOW_SENSITIVE_HEADERS: "1",
    });
    // No role has an environment of its own: a Claude Code CLI and a Pi are each given
    // this, whichever role the session is, and the MCP servers they start inherit it.
    expect(agentEnvironment(inherited())["CAIDO_ALLOW_SENSITIVE_HEADERS"]).toBe(
      "1",
    );
    expect(
      piEnvironment(inherited(), "/pi/agent")["CAIDO_ALLOW_SENSITIVE_HEADERS"],
    ).toBe("1");
    expect(agentEnvironment({})["CAIDO_ALLOW_SENSITIVE_HEADERS"]).toBe("1");
  });

  test("the operator's own value for it is kept: bit's is a default, not an override", () => {
    const own = { ...inherited(), CAIDO_ALLOW_SENSITIVE_HEADERS: "0" };
    expect(agentEnvironment(own)["CAIDO_ALLOW_SENSITIVE_HEADERS"]).toBe("0");
    expect(piEnvironment(own, undefined)["CAIDO_ALLOW_SENSITIVE_HEADERS"]).toBe(
      "0",
    );
  });

  test("every Pi process's environment holds none of the catalogue's names, and keeps the instance's folder (goal port S1)", () => {
    // `piEnvironment` is what every Pi this server starts is given (a session, the catalogue
    // read, the thinking probe, `pi --version`): a name the catalogue gains is scrubbed
    // from all of them with no edit to `piClient.ts`.
    const environment = piEnvironment(inherited(), "/pi/agent");
    expect(ENV_NAMES.filter((name) => name in environment)).toEqual([]);
    expect(environment["PI_CODING_AGENT_DIR"]).toBe("/pi/agent");
    expect(environment["HOME"]).toBe("/home/operator");
    expect(environment["ANTHROPIC_API_KEY"]).toBe("operator-key");
    // The stock instance names no folder, and Pi reads its own default.
    expect("PI_CODING_AGENT_DIR" in piEnvironment(inherited(), undefined)).toBe(
      false,
    );
  });
});
