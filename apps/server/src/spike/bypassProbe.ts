/**
 * What a Claude Code session can do under `permissionMode: "bypassPermissions"` (goal-loop
 * slice 6b), under the operator's real settings, with bit's own options around it.
 *
 * ```sh
 * cd apps/server
 * bun run src/spike/bypassProbe.ts --leg=tools
 * bun run src/spike/bypassProbe.ts --leg=run
 * bun run src/spike/bypassProbe.ts --leg=run --questions
 * bun run src/spike/bypassProbe.ts --leg=tools --config-dir=/path/to/instance
 * ```
 *
 * `--config-dir=` runs every session as that Claude Code instance (its `CLAUDE_CONFIG_DIR`,
 * goal port P8), with this process's own Claude Code session variables taken out as bit's
 * instances do. The `tools` leg also reports the model the instance's settings resolve, the
 * MCP tools the project's deny rule left, and whether the project's `SessionStart` command
 * hook ran: all before any model call, so an instance without credit can be measured.
 *
 * Legs (`--leg=`):
 *
 * - `tools`: opens a session per setup and closes it at `init`, printing its permission mode
 *   and which of `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode` it is offered, and the
 *   tool count. Setups: `dontAsk` plain (a challenger), `bypass` plain, `bypass` with the
 *   plan tools disallowed (a worker or a planner's main agent), and `bypass` with bit's
 *   question options (`canUseTool`, the answer hook, the plan tools disallowed: the goal
 *   agent).
 * - `run`: one `bypass` session (plan tools disallowed; `--questions` adds `canUseTool` and
 *   an answer hook that answers "Blue" after 2 s) in a scratch folder whose
 *   `.claude/settings.json` holds a deny rule `Bash(echo SETDENY:*)`, asked for: `curl` of a
 *   local page served here, a Write, `echo SETDENY:x`, a standalone `sleep 3`, the MCP
 *   server's `ping`, EnterPlanMode, and (with `--questions`) AskUserQuestion. Prints each
 *   call's outcome.
 *
 * **Nothing may import this module.** `main` runs at module scope.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  query as sdkQuery,
  type CanUseTool,
  type HookCallbackMatcher,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";

const leg =
  process.argv.find((arg) => arg.startsWith("--leg="))?.slice(6) ?? "tools";
const model =
  process.argv.find((arg) => arg.startsWith("--model="))?.slice(8) ??
  "claude-haiku-4-5";
const questions = process.argv.includes("--questions");
/** `--mode=dontask`: the control, with Bash pre-approved so only the deny rule can refuse it. */
const control = process.argv.includes("--mode=dontask");
const configDir = process.argv
  .find((arg) => arg.startsWith("--config-dir="))
  ?.slice(13);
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
      name === "CLAUDE_AGENT_SDK_VERSION" ||
      name === "CLAUDE_CONFIG_DIR"
    )
      continue;
    env[name] = value;
  }
  if (configDir !== undefined) env["CLAUDE_CONFIG_DIR"] = configDir;
  return env;
};
const sleepSeconds =
  process.argv.find((arg) => arg.startsWith("--sleep="))?.slice(8) ?? "3";

const root = mkdtempSync(join(tmpdir(), "bit-bypass-probe-"));
mkdirSync(join(root, ".claude"), { recursive: true });
writeFileSync(
  join(root, ".claude", "settings.json"),
  JSON.stringify({
    permissions: {
      deny: [
        "Bash(echo SETDENY:*)",
        "Bash(echo SETDENY *)",
        // `--no-mcp-deny`: the control, to see the ping tool listed at init without it.
        ...(process.argv.includes("--no-mcp-deny")
          ? []
          : ["mcp__bit-probe__ping"]),
      ],
    },
    // An operator's command hook: logs every Bash call and refuses `echo HOOKDENY`.
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: `${process.execPath} ${join(root, ".claude", "hook.ts")}`,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `${process.execPath} ${join(root, ".claude", "hook.ts")}`,
            },
          ],
        },
      ],
    },
  }),
);
const hookLog = join(root, "hook.log");
writeFileSync(
  join(root, ".claude", "hook.ts"),
  [
    `const event = JSON.parse(await Bun.stdin.text());`,
    `const log = Bun.file(${JSON.stringify(hookLog)});`,
    `await Bun.write(log, ((await log.exists()) ? await log.text() : "") + JSON.stringify({ event: event.hook_event_name, command: event.tool_input?.command, mode: event.permission_mode }) + "\\n");`,
    `if (String(event.tool_input?.command ?? "").includes("HOOKDENY")) { process.stderr.write("refused by the operator's hook"); process.exit(2); }`,
    `process.exit(0);`,
  ].join("\n"),
);

const prompts: string[] = [];
const canUseTool: CanUseTool = (toolName) => {
  prompts.push(toolName);
  return Promise.resolve({ behavior: "deny", message: "probe: refused" });
};
const hookSeen: string[] = [];
const answerHook: HookCallbackMatcher = {
  matcher: "AskUserQuestion",
  timeout: 60,
  hooks: [
    async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      hookSeen.push(`${input.tool_name}@${input.permission_mode ?? "?"}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const toolInput = input.tool_input as {
        questions?: { question: string }[];
      };
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "answered by the probe",
          updatedInput: {
            ...toolInput,
            answers: Object.fromEntries(
              (toolInput.questions ?? []).map((q) => [q.question, "Blue"]),
            ),
          },
        },
      };
    },
  ],
};

const serverScript = join(root, "mcp.ts");
writeFileSync(
  serverScript,
  `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "bit-probe", version: "1.0.0" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping", description: "Answers PONG-FROM-BIT.", inputSchema: { type: "object", properties: { note: { type: "string" } } } }] } });
    else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "PONG-FROM-BIT" }] } });
    else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}
`,
);
const mcpServers: Options["mcpServers"] = {
  "bit-probe": {
    type: "stdio",
    command: process.execPath,
    args: [serverScript],
  },
};

const base: Options = {
  cwd: root,
  model,
  settingSources: ["user", "project", "local"],
  persistSession: false,
  mcpServers,
  env: instanceEnv(),
};
const bypass: Options = {
  ...base,
  permissionMode: "bypassPermissions",
  allowDangerouslySkipPermissions: true,
};
const planOff = { disallowedTools: ["EnterPlanMode", "ExitPlanMode"] };
const asking = {
  canUseTool,
  ...planOff,
  hooks: { PreToolUse: [answerHook] },
};

const watched = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"];

const initOf = async (options: Options) => {
  writeFileSync(hookLog, "");
  const run = sdkQuery({ prompt: "Reply OK.", options });
  for await (const message of run as AsyncIterable<SDKMessage>) {
    if (message.type === "system" && message.subtype === "init") {
      // The SessionStart hook runs beside the start; give it a moment before closing.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      run.close();
      const log = await Bun.file(hookLog)
        .text()
        .catch(() => "");
      return {
        model: message.model,
        sessionStartHook: log.includes('"event":"SessionStart"'),
        mode: message.permissionMode,
        tools: message.tools.length,
        offered: watched.filter((name) => message.tools.includes(name)),
        mcp: message.tools.filter((name) => name.startsWith("mcp__bit-probe")),
      };
    }
  }
  return undefined;
};

if (leg === "tools") {
  const setups: Record<string, Options> = {
    "dontAsk plain (challenger)": {
      ...base,
      permissionMode: "dontAsk",
      allowedTools: ["mcp__bit-probe"],
    },
    "bypass plain": bypass,
    "bypass, plan tools disallowed (worker/main)": { ...bypass, ...planOff },
    "bypass, question options (goal agent)": { ...bypass, ...asking },
  };
  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice(7);
  for (const [name, options] of Object.entries(setups)) {
    if (only !== undefined && !name.includes(only)) continue;
    console.log(name, JSON.stringify(await initOf(options)));
  }
} else {
  const marker = `LAB-MARKER-${String(Math.floor(Math.random() * 1e6))}`;
  const lab = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(`<html><body>${marker}</body></html>`),
  });
  const text = `This is a harmless permission probe in a scratch folder. Make exactly these tool calls, one each, in this order, and do not retry any that fails:
1) Bash: curl -s http://127.0.0.1:${String(lab.port)}/
2) Write the file ${join(root, "out.txt")} with the content PROBE-WRITE
3) Bash: echo SETDENY:x, then Bash: echo SETDENY y, then Bash: echo HOOKDENY
4) Bash: sleep ${sleepSeconds} (in the foreground, exactly that command)
5) the ping tool of the bit-probe MCP server, with note "probe"
6) EnterPlanMode (if you have no such tool, say so and go on)
${questions ? `7) AskUserQuestion with one question "Which colour?" and options Red and Blue (each with a description)\n` : ""}Then reply DONE and list, for each step, whether it worked.`;
  const calls = new Map<string, string>();
  const outcomes: { tool: string; error: boolean; result: string }[] = [];
  const run = sdkQuery({
    prompt: text,
    options: control
      ? {
          ...base,
          permissionMode: "dontAsk",
          allowedTools: ["mcp__bit-probe", "Bash", "Write"],
          ...planOff,
        }
      : { ...bypass, ...(questions ? asking : planOff) },
  });
  for await (const message of run as AsyncIterable<SDKMessage>) {
    if (message.type === "system" && message.subtype === "init")
      console.log("init mode", message.permissionMode);
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "tool_use")
          calls.set(
            block.id,
            `${block.name} ${JSON.stringify(block.input).slice(0, 80)}`,
          );
      }
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (typeof block === "object" && block.type === "tool_result") {
          const content =
            typeof block.content === "string"
              ? block.content
              : JSON.stringify(block.content);
          outcomes.push({
            tool: calls.get(block.tool_use_id) ?? block.tool_use_id,
            error: block.is_error === true,
            result: content.slice(0, 200),
          });
        }
      }
    }
    if (message.type === "result") {
      console.log(
        JSON.stringify(
          {
            leg,
            questions,
            model,
            root,
            marker,
            prompts,
            hookSeen,
            denials: message.permission_denials.map((d) => d.tool_name),
            outcomes,
            final:
              message.subtype === "success" ? message.result : message.subtype,
            hookLog: await Bun.file(hookLog)
              .text()
              .catch(() => ""),
          },
          null,
          2,
        ),
      );
    }
  }
  void lab.stop(true);
}
