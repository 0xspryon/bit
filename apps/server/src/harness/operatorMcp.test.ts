/**
 * The operator's MCP registrations as bit reads them before it starts a triager
 * (Follow-ups E, items 2 and 3b): which file on each harness, and what counts as "none".
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  claudeCodeMcpFile,
  piMcpFile,
  readOperatorMcpServers,
} from "./operatorMcp";

const scratch = mkdtempSync(join(tmpdir(), "bit-operator-mcp-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let counter = 0;
const file = (text: string): string => {
  counter += 1;
  const path = join(scratch, `f${String(counter)}.json`);
  writeFileSync(path, text);
  return path;
};

describe("the file each harness reads its user-level MCP servers from", () => {
  test("Claude Code: the instance's config folder, else CLAUDE_CONFIG_DIR, else the home folder; always .claude.json", () => {
    expect(claudeCodeMcpFile("/cc/zai", { CLAUDE_CONFIG_DIR: "/other" })).toBe(
      "/cc/zai/.claude.json",
    );
    expect(claudeCodeMcpFile(undefined, { CLAUDE_CONFIG_DIR: "/other" })).toBe(
      "/other/.claude.json",
    );
    expect(claudeCodeMcpFile(undefined, {})).toBe(
      join(homedir(), ".claude.json"),
    );
    expect(claudeCodeMcpFile(undefined, { CLAUDE_CONFIG_DIR: "" })).toBe(
      join(homedir(), ".claude.json"),
    );
  });

  test("Pi: mcp.json in the agent folder", () => {
    expect(piMcpFile("/pi/agent")).toBe("/pi/agent/mcp.json");
  });
});

describe("what a file registers", () => {
  test("its mcpServers, by name", () => {
    const path = file(
      JSON.stringify({
        mcpServers: { caido: { command: "x" }, other: { url: "http://y" } },
        projects: { "/p": { mcpServers: { local: {} } } },
      }),
    );
    expect(readOperatorMcpServers(path)).toEqual({
      _tag: "listed",
      names: ["caido", "other"],
      file: path,
    });
  });

  test('a server switched off with "enabled": false is not counted', () => {
    const path = file(
      JSON.stringify({
        mcpServers: {
          off: { command: "x", enabled: false },
          on: { command: "y" },
        },
      }),
    );
    expect(readOperatorMcpServers(path)).toMatchObject({ names: ["on"] });
  });

  test("none: a missing file, a file without mcpServers, an empty mcpServers", () => {
    const missing = join(scratch, "absent.json");
    expect(readOperatorMcpServers(missing)).toEqual({
      _tag: "listed",
      names: [],
      file: missing,
    });
    expect(readOperatorMcpServers(file("{}"))).toMatchObject({ names: [] });
    expect(readOperatorMcpServers(file('{"mcpServers":{}}'))).toMatchObject({
      names: [],
    });
  });

  test("a leading byte-order mark is read past, as Pi reads it", () => {
    expect(
      readOperatorMcpServers(file('\uFEFF{"mcpServers":{"caido":{}}}')),
    ).toMatchObject({ _tag: "listed", names: ["caido"] });
  });

  test("a file that is not JSON, or cannot be read, is unknown — never none", () => {
    expect(readOperatorMcpServers(file('{"mcpServers":'))._tag).toBe("unknown");
    // A folder where the file should be: it exists, and it cannot be read as one.
    expect(readOperatorMcpServers(scratch)._tag).toBe("unknown");
  });
});
