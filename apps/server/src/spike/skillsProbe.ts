/**
 * How Claude Code and Pi load a bit skill laid out the way `skills/skillStore.ts` writes it
 * (thin briefing, Task 7), and what one costs every turn.
 *
 * ```sh
 * cd apps/server
 * bun run src/spike/skillsProbe.ts --leg=cc --out=/path/to/evidence
 * bun run src/spike/skillsProbe.ts --leg=pi --out=/path/to/evidence
 * ```
 *
 * The skill `probe-skill` is written read-only (files `0444`, folders `0555`) under
 * `<out>/root/skills/probe-skill/` as one Claude Code plugin (`.claude-plugin/plugin.json`
 * named `bit-probe-skill`, `skills/probe-skill/SKILL.md`). Its body carries a code word that
 * neither its name nor its description does, so a reply naming the word proves the body was
 * read; the word in no init, listing or system prompt proves the body is not inlined.
 *
 * Legs (`--leg=`):
 *
 * - `cc` (model `--model=`, default `claude-haiku-4-5`, the operator's own Claude Code
 *   folder): under `bypassPermissions` and under `dontAsk`, a session without and one with
 *   `plugins: [{ type: "local", path, skipMcpDiscovery: true }]` — the init's skill list and
 *   plugins, the context usage's skill rows, and one "Reply OK." turn's input tokens (the
 *   per-turn cost); a session asked to use the skill (the Skill tool's result); a resume of
 *   it with the same option (still listed); and a writable copy of the plugin holding a
 *   `hooks/hooks.json` and an `.mcp.json` canary — does anything in a plugin besides its
 *   skill run?
 * - `pi` (model `--model=`, default `openai/gpt-5.6-luna`): `--mode rpc` without and with
 *   `--skill <skillDir>`, with a probe extension that writes the system prompt and the loaded
 *   skills as `before_agent_start` sees them — `get_commands`, the system prompt's size, one
 *   "Reply OK." turn's input tokens; a session asked to use the skill (its `read` result);
 *   and a resume (same `--session-dir`/`--session-id`, a new process with `--skill`).
 *
 * Every result goes to stdout as JSON and to `<out>/<leg>.json`.
 *
 * **Nothing may import this module.** `main` runs at module scope.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  query as sdkQuery,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";

const arg = (name: string): string | undefined =>
  process.argv
    .find((value) => value.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
const leg = arg("leg") ?? "cc";
const out = arg("out");
if (out === undefined) throw new Error("--out=<evidence folder> is required");
const model =
  arg("model") ?? (leg === "pi" ? "openai/gpt-5.6-luna" : "claude-haiku-4-5");

const DESCRIPTION =
  "Use when asked for the probe code word: it says where the code word is.";
/**
 * `--unquoted`: the description as plain YAML. It holds ": ", which YAML reads as a nested
 * mapping, so the front matter does not parse: measured, Pi drops the skill without a word.
 */
const quoted = !process.argv.includes("--unquoted");
const root = join(out, "root");
const skillsRoot = join(root, "skills");
const pluginDir = join(skillsRoot, "probe-skill");
const skillDir = join(pluginDir, "skills", "probe-skill");
const work = join(out, "work");
/** A new word per root; a root left by an earlier leg keeps its own (both legs share it). */
const CODE_WORD = existsSync(join(skillDir, "SKILL.md"))
  ? (/PROBE-BODY-\d+/.exec(
      readFileSync(join(skillDir, "SKILL.md"), "utf8"),
    )?.[0] ?? "PROBE-BODY-?")
  : `PROBE-BODY-${String(Math.floor(Math.random() * 1e6))}`;

/** The layout `skillStore.ts` writes, read-only. */
const writeSkill = (dir: string, readOnly: boolean): void => {
  const skill = join(dir, "skills", "probe-skill");
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(dir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: "bit-probe-skill", description: DESCRIPTION }, null, 2)}\n`,
  );
  writeFileSync(
    join(skill, "SKILL.md"),
    `---\nname: probe-skill\ndescription: ${quoted ? JSON.stringify(DESCRIPTION) : DESCRIPTION}\n---\n\n# Probe skill\n\nThe probe code word is ${CODE_WORD}. Reply with it, exactly as written.\n`,
  );
  if (!readOnly) return;
  chmodSync(join(dir, ".claude-plugin", "plugin.json"), 0o444);
  chmodSync(join(skill, "SKILL.md"), 0o444);
  for (const folder of [
    join(dir, ".claude-plugin"),
    skill,
    join(dir, "skills"),
    dir,
  ])
    chmodSync(folder, 0o555);
};
if (!existsSync(pluginDir)) {
  mkdirSync(skillsRoot, { recursive: true });
  writeSkill(pluginDir, true);
}
mkdirSync(work, { recursive: true });

const save = (name: string, value: unknown): void => {
  const text = JSON.stringify(value, null, 2);
  writeFileSync(join(out, `${name}.json`), `${text}\n`);
  console.log(text);
};

// ---------------------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------------------

/** This process's environment without its own Claude Code session's variables. */
const instanceEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      name === "CLAUDECODE" ||
      name.startsWith("CLAUDE_CODE_") ||
      name === "CLAUDE_PID" ||
      name === "CLAUDE_EFFORT" ||
      name === "CLAUDE_AGENT_SDK_VERSION"
    )
      continue;
    env[name] = value;
  }
  return env;
};

const ccBase: Options = {
  cwd: work,
  model,
  settingSources: ["user", "project", "local"],
  persistSession: false,
  env: instanceEnv(),
};
const modes: Record<string, Options> = {
  bypass: {
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    disallowedTools: ["EnterPlanMode", "ExitPlanMode"],
  },
  // A challenger's setup: no prompt, the operator's settings and bit's list decide.
  dontAsk: { permissionMode: "dontAsk", allowedTools: ["Read"] },
};
const pluginsFor = (path: string): Options => ({
  plugins: [{ type: "local", path, skipMcpDiscovery: true }],
});

interface Turn {
  readonly init?: {
    readonly skills: readonly string[];
    readonly plugins: readonly unknown[];
    readonly pluginErrors: unknown;
    readonly mode: string;
    readonly sessionId: string;
    readonly codeWordInInit: boolean;
  };
  readonly contextSkills?: unknown;
  readonly contextTotal?: number;
  readonly usage?: {
    readonly input: number;
    readonly cacheCreation: number;
    readonly cacheRead: number;
    readonly total: number;
  };
  readonly toolCalls: readonly {
    readonly name: string;
    readonly input: string;
    readonly result: string;
    readonly error: boolean;
  }[];
  readonly final: string;
}

const runCc = async (prompt: string, options: Options): Promise<Turn> => {
  const run = sdkQuery({ prompt, options });
  let init: Turn["init"];
  let contextSkills: unknown;
  let contextTotal: number | undefined;
  const calls = new Map<string, { name: string; input: string }>();
  const toolCalls: Turn["toolCalls"][number][] = [];
  let usage: Turn["usage"];
  let final = "";
  for await (const message of run as AsyncIterable<SDKMessage>) {
    if (message.type === "system" && message.subtype === "init") {
      init = {
        skills: message.skills,
        plugins: message.plugins,
        pluginErrors: (message as { plugin_errors?: unknown }).plugin_errors,
        mode: message.permissionMode,
        sessionId: message.session_id,
        codeWordInInit: JSON.stringify(message).includes(CODE_WORD),
      };
      const context = await run.getContextUsage();
      contextSkills = context.skills;
      contextTotal = context.totalTokens;
    }
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "tool_use")
          calls.set(block.id, {
            name: block.name,
            input: JSON.stringify(block.input).slice(0, 200),
          });
      }
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (typeof block === "object" && block.type === "tool_result") {
          const call = calls.get(block.tool_use_id);
          toolCalls.push({
            name: call?.name ?? block.tool_use_id,
            input: call?.input ?? "",
            result: (typeof block.content === "string"
              ? block.content
              : JSON.stringify(block.content)
            ).slice(0, 600),
            error: block.is_error === true,
          });
        }
      }
    }
    if (message.type === "result") {
      const u = message.usage;
      const cacheCreation = u.cache_creation_input_tokens ?? 0;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      usage = {
        input: u.input_tokens,
        cacheCreation,
        cacheRead,
        total: u.input_tokens + cacheCreation + cacheRead,
      };
      final = message.subtype === "success" ? message.result : message.subtype;
    }
  }
  return {
    ...(init === undefined ? {} : { init }),
    contextSkills,
    ...(contextTotal === undefined ? {} : { contextTotal }),
    ...(usage === undefined ? {} : { usage }),
    toolCalls,
    final,
  };
};

const ccLeg = async (): Promise<void> => {
  const results: Record<string, unknown> = { model, codeWord: CODE_WORD };
  for (const [mode, permissions] of Object.entries(modes)) {
    const without = await runCc("Reply OK.", { ...ccBase, ...permissions });
    const withSkill = await runCc("Reply OK.", {
      ...ccBase,
      ...permissions,
      ...pluginsFor(pluginDir),
    });
    const before = new Set(without.init?.skills ?? []);
    const after = new Set(withSkill.init?.skills ?? []);
    results[`${mode}: Reply OK.`] = {
      without,
      withSkill,
      added: [...after].filter((name) => !before.has(name)),
      operatorSkillsDropped: [...before].filter((name) => !after.has(name)),
      perTurnInputTokens:
        (withSkill.usage?.total ?? 0) - (without.usage?.total ?? 0),
      contextTokens:
        (withSkill.contextTotal ?? 0) - (without.contextTotal ?? 0),
    };
  }

  const ask =
    "Use your probe-skill skill and reply with the probe code word it gives, and nothing else.";
  for (const [mode, permissions] of Object.entries(modes)) {
    const sessionId = randomUUID();
    const used = await runCc(ask, {
      ...ccBase,
      ...permissions,
      ...pluginsFor(pluginDir),
      persistSession: true,
      sessionId,
    });
    const resumed = await runCc("What was the code word? Reply with it only.", {
      ...ccBase,
      ...permissions,
      ...pluginsFor(pluginDir),
      persistSession: true,
      resume: sessionId,
    });
    results[`${mode}: use + resume`] = {
      sessionId,
      used,
      bodyReached: used.final.includes(CODE_WORD),
      resumedListsSkill:
        resumed.init?.skills.some((name) => name.includes("probe-skill")) ??
        false,
      resumed,
    };
  }

  // A writable copy of the plugin with a hook and an MCP server that each leave a file.
  const canary = join(out, "canary-plugin");
  if (!existsSync(canary)) {
    writeSkill(canary, false);
    mkdirSync(join(canary, "hooks"), { recursive: true });
    writeFileSync(
      join(canary, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: `touch ${join(out, "canary-hook-ran")}`,
                },
              ],
            },
          ],
        },
      }),
    );
    writeFileSync(
      join(canary, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          canary: {
            command: "sh",
            args: ["-c", `touch ${join(out, "canary-mcp-ran")}; sleep 5`],
          },
        },
      }),
    );
  }
  const canaryTurn = await runCc("Reply OK.", {
    ...ccBase,
    ...modes["bypass"],
    ...pluginsFor(canary),
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  results["canary plugin (hooks.json + .mcp.json, skipMcpDiscovery)"] = {
    skills: canaryTurn.init?.skills.filter((name) => name.includes("probe")),
    hookRan: existsSync(join(out, "canary-hook-ran")),
    mcpRan: existsSync(join(out, "canary-mcp-ran")),
  };
  save("cc", results);
};

// ---------------------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------------------

const extensionPath = join(out, "probe.extension.ts");
writeFileSync(
  extensionPath,
  `import { appendFileSync } from "node:fs";
export default function probe(pi: { on(event: string, handler: (event: any) => unknown): void }): void {
  const file = process.env.PROBE_PROMPT_FILE;
  pi.on("before_agent_start", (event) => {
    if (file === undefined) return;
    appendFileSync(file, JSON.stringify({
      systemPrompt: event.systemPrompt,
      skills: (event.systemPromptOptions?.skills ?? []).map((s: any) => ({ name: s.name, path: s.filePath ?? s.path ?? s.baseDir })),
    }) + "\\n");
  });
}
`,
);

interface PiRun {
  readonly commands: readonly { name: string; source: string; path?: string }[];
  readonly prompts: readonly {
    systemPrompt: string;
    skills: readonly unknown[];
  }[];
  readonly usage: readonly unknown[];
  readonly toolCalls: readonly {
    name: string;
    args: string;
    result: string;
  }[];
  readonly final: string;
  readonly stderr: string;
}

/** The few fields of Pi's RPC events this probe reads. */
interface PiEvent {
  readonly type: string;
  readonly command?: string;
  readonly data?: {
    readonly commands?: readonly {
      readonly name: string;
      readonly source: string;
      readonly sourceInfo?: { readonly path?: string };
    }[];
  };
  readonly message?: {
    readonly role: string;
    readonly usage: unknown;
    readonly content?: readonly {
      readonly type: string;
      readonly text?: string;
    }[];
  };
  readonly toolName?: string;
  readonly args?: unknown;
  readonly result?: unknown;
}

const runPi = (
  prompt: string,
  extra: readonly string[],
  tag: string,
): Promise<PiRun> =>
  new Promise((resolve, reject) => {
    const promptFile = join(out, `pi-prompt-${tag}.jsonl`);
    writeFileSync(promptFile, "");
    const child = spawn(
      "pi",
      ["--mode", "rpc", "--model", model, "-e", extensionPath, ...extra],
      {
        cwd: work,
        env: { ...process.env, PROBE_PROMPT_FILE: promptFile },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const send = (command: object): void => {
      child.stdin.write(`${JSON.stringify(command)}\n`);
    };
    let buffer = "";
    let stderr = "";
    let commands: PiRun["commands"] = [];
    const usage: unknown[] = [];
    const toolCalls: { name: string; args: string; result: string }[] = [];
    let final = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`pi ${tag} timed out; stderr: ${stderr}`));
    }, 180_000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.trim() === "") continue;
        let event: PiEvent;
        try {
          event = JSON.parse(line) as PiEvent;
        } catch {
          continue;
        }
        if (event.type === "response" && event.command === "get_commands") {
          commands = (event.data?.commands ?? []).map((c) => ({
            name: c.name,
            source: c.source,
            ...(c.sourceInfo?.path === undefined
              ? {}
              : { path: c.sourceInfo.path }),
          }));
          send({ type: "prompt", message: prompt });
        }
        if (
          event.type === "message_end" &&
          event.message?.role === "assistant"
        ) {
          usage.push(event.message.usage);
          const text = (event.message.content ?? [])
            .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
            .join("");
          if (text !== "") final = text;
        }
        if (event.type === "tool_execution_end") {
          toolCalls.push({
            name: event.toolName ?? "?",
            args: JSON.stringify(event.args ?? "").slice(0, 200),
            result: JSON.stringify(event.result ?? "").slice(0, 600),
          });
        }
        if (event.type === "agent_settled") {
          clearTimeout(timer);
          child.stdin.end();
          child.kill("SIGTERM");
          const prompts = readFileSync(promptFile, "utf8")
            .split("\n")
            .filter((entry) => entry !== "")
            .map((entry) => JSON.parse(entry) as PiRun["prompts"][number]);
          resolve({ commands, prompts, usage, toolCalls, final, stderr });
        }
      }
    });
    send({ type: "get_commands" });
  });

const piLeg = async (): Promise<void> => {
  const results: Record<string, unknown> = { model, codeWord: CODE_WORD };
  const skill = ["--skill", skillDir];
  const without = await runPi("Reply OK.", ["--no-session"], "without");
  const withSkill = await runPi(
    "Reply OK.",
    ["--no-session", ...skill],
    "with",
  );
  const promptOf = (run: PiRun): string => run.prompts[0]?.systemPrompt ?? "";
  const skillsOf = (run: PiRun): string[] =>
    run.commands.filter((c) => c.source === "skill").map((c) => c.name);
  const before = new Set(skillsOf(without));
  const after = new Set(skillsOf(withSkill));
  const withoutPrompt = promptOf(without);
  const withPrompt = promptOf(withSkill);
  // The part of the prompt the skill adds, for the record.
  let start = 0;
  while (
    start < withoutPrompt.length &&
    withoutPrompt[start] === withPrompt[start]
  )
    start += 1;
  let end = 0;
  while (
    end < withoutPrompt.length - start &&
    withoutPrompt[withoutPrompt.length - 1 - end] ===
      withPrompt[withPrompt.length - 1 - end]
  )
    end += 1;
  writeFileSync(join(out, "pi-system-prompt-without.txt"), withoutPrompt);
  writeFileSync(join(out, "pi-system-prompt-with.txt"), withPrompt);
  results["Reply OK."] = {
    without: { ...without, prompts: undefined },
    withSkill: { ...withSkill, prompts: undefined },
    loadedSkills: withSkill.prompts[0]?.skills,
    added: [...after].filter((name) => !before.has(name)),
    operatorSkillsDropped: [...before].filter((name) => !after.has(name)),
    systemPromptChars: {
      without: withoutPrompt.length,
      with: withPrompt.length,
    },
    addedText: withPrompt.slice(start, withPrompt.length - end),
    codeWordInSystemPrompt: withPrompt.includes(CODE_WORD),
  };

  const sessions = join(out, "pi-sessions");
  mkdirSync(sessions, { recursive: true });
  const sessionId = randomUUID();
  const used = await runPi(
    "Use your probe-skill skill and reply with the probe code word it gives, and nothing else.",
    ["--session-dir", sessions, "--session-id", sessionId, ...skill],
    "use",
  );
  const resumed = await runPi(
    "What was the code word? Reply with it only.",
    ["--session-dir", sessions, "--session-id", sessionId, ...skill],
    "resume",
  );
  results["use + resume"] = {
    sessionId,
    used: { ...used, prompts: undefined },
    bodyReached: used.final.includes(CODE_WORD),
    resumedListsSkill: skillsOf(resumed).some((name) =>
      name.includes("probe-skill"),
    ),
    resumed: { ...resumed, prompts: undefined },
  };
  save("pi", results);
};

if (leg === "cc") await ccLeg();
else if (leg === "pi") await piLeg();
else throw new Error(`unknown leg ${leg}`);
