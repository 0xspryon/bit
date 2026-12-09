/**
 * The MCP servers the operator registered for an instance's sessions (Follow-ups E, items 2
 * and 3b): what bit reads to know, before it starts a triager, whether that triager would
 * have a proxy read tool at all.
 *
 * ## The route, on both harnesses
 *
 * bit registers no proxy MCP and never talks to the proxy (operator, 2026-11-29). A worker's
 * and a triager's proxy tools come from the operator's **own** registration, which the
 * harness reads from the instance's folder and starts itself, with the environment bit gives
 * the harness (`agentEnvironment.ts`, which carries `CAIDO_ALLOW_SENSITIVE_HEADERS=1`):
 *
 * - **Claude Code**: the user-scope `mcpServers` of `<CLAUDE_CONFIG_DIR>/.claude.json`, or of
 *   `~/.claude.json` without one. A triager runs in a folder bit makes for that run, so it
 *   sees only these (findings F4, measured).
 * - **Pi** (1.8.0, measured 2026-12-08): its built-in MCP client reads the user-level
 *   `mcpServers` of `<agentDir>/mcp.json` (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`) in
 *   every session, bit's RPC sessions included; it opens with the legacy `initialize`, which
 *   `caido-mcp-server` answers, and a stdio server inherits Pi's environment. So the route
 *   needs nothing of bit beyond the environment it already gives: the operator registers the
 *   server there, as they do for Claude Code. A project `.pi/mcp.json` is read only in a
 *   trusted project, which a folder of bit's is not.
 *
 * ## What "has a proxy read tool" means here
 *
 * bit cannot name the proxy, so it asks the one thing it can without naming it: **does the
 * instance's own configuration register any MCP server?** bit's own server is never in these
 * files (it is added per session, through the SDK on Claude Code and bit's extension on Pi),
 * so any entry is the operator's. None, and a triager would have no tool to read a cited
 * request with: it is not started, and the positive is recorded couldn't-check at once.
 *
 * The files, not the live session, because a session's tool list costs a session: Claude
 * Code starts its CLI only at the first prompt, and Pi connects its servers in the
 * background after the process starts. Reading the file the harness itself reads is instant
 * and needs no model. What it cannot see, the triager still meets as before and answers
 * couldn't-check itself (about 10 s on Haiku): a registered server that fails to start, one
 * that is not the proxy, or — on Claude Code — one whose tools the instance's settings do
 * not allow. Servers from a Claude Code plugin or a claude.ai connector, or registered by an
 * operator's Pi extension, are not counted: they are not where the operator registers the
 * proxy, and counting them would start a triager that finds no proxy.
 *
 * An unreadable file is **unknown**, never "none": the triager is started as before, so a
 * file being written at that moment cannot cost a positive its check.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What an instance's configuration says of the operator's MCP servers. */
export type OperatorMcpServers =
  | {
      readonly _tag: "listed";
      /** The servers registered and not switched off, by name; empty: none. */
      readonly names: readonly string[];
      /** The file they were read from, for the sentence the operator is shown. */
      readonly file: string;
    }
  | {
      readonly _tag: "unknown";
      readonly reason: string;
    };

/**
 * The file a Claude Code CLI started with `configDir` (else `environment`'s
 * `CLAUDE_CONFIG_DIR`) reads its user-scope MCP servers from.
 */
export const claudeCodeMcpFile = (
  configDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string => {
  const named = configDir ?? environment["CLAUDE_CONFIG_DIR"];
  return join(
    named === undefined || named === "" ? homedir() : named,
    ".claude.json",
  );
};

/** The file Pi reads its user-level MCP servers from, for an agent folder. */
export const piMcpFile = (agentDir: string): string =>
  join(agentDir, "mcp.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `mcpServers` of `file`, by name. With `honoursEnabled` (Pi's switch), a server entry
 * `"enabled": false` is left out; Claude Code has no such switch and starts it anyway
 * (Follow-ups E review 1, M1-1, measured), so its reader counts it. A missing file registers
 * nothing; one that cannot be read or parsed is unknown.
 */
export const readOperatorMcpServers = (
  file: string,
  options: { readonly honoursEnabled: boolean },
): OperatorMcpServers => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT")
      return { _tag: "listed", names: [], file };
    return {
      _tag: "unknown",
      reason: `${file} could not be read: ${String(cause)}`,
    };
  }
  let parsed: unknown;
  try {
    // Pi accepts a file that starts with a byte-order mark (1.4.0), so this does too.
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch (cause) {
    return { _tag: "unknown", reason: `${file} is not JSON: ${String(cause)}` };
  }
  const servers = isRecord(parsed) ? parsed["mcpServers"] : undefined;
  if (!isRecord(servers)) return { _tag: "listed", names: [], file };
  return {
    _tag: "listed",
    names: Object.entries(servers)
      .filter(
        ([, entry]) =>
          !(
            options.honoursEnabled &&
            isRecord(entry) &&
            entry["enabled"] === false
          ),
      )
      .map(([name]) => name),
    file,
  };
};
