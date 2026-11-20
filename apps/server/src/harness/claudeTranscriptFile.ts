/**
 * Where a Claude Code session ran, read from its transcript file (goal port P2).
 *
 * **Why the SDK's own answer is not enough.** `getSessionInfo` reports a session only when it
 * has something to call it — a custom or AI title, the transcript's `last-prompt` text, a
 * `summary` entry, or a first prompt — and its first prompt skips any user message that
 * starts like a tag (`sdk-firstprompt-skips-tagged-messages`). Every message bit sends
 * starts with `<bit_message kind="…">`, and CLI 2.1.310 writes its `last-prompt` entries for
 * those with no `lastPrompt` text at all (measured live, goal port P2: a z.ai instance's
 * session whose only turn failed had two such entries and no title). So a session bit opened
 * that has no AI title yet — its first turn cut by a restart, stopped, or failed before the
 * CLI titled it — is "no info" to the SDK, which `sessionContinuation` read as "the CLI swept
 * it", and a restart opened a fresh session in its place.
 *
 * The transcript is still there, and every entry the CLI writes for a turn carries the `cwd`
 * it ran in — the one fact `sessionContinuation` needs beyond "there is a conversation". So
 * the file is found the way the SDK finds it (any project folder under the config folder's
 * `projects/`, named for the session id) and read for the first `cwd`.
 *
 * Reads only the start of the file: the `cwd` is on the first turn's entries, and a long
 * transcript is megabytes.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** How much of a transcript is read for its `cwd`: the first entries' worth. */
const HEAD_BYTES = 256 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The config folder the stock instance's CLI and the SDK's in-process readers use: the
 * server's own `CLAUDE_CONFIG_DIR`, else `~/.claude` — the SDK's own rule.
 */
export const defaultClaudeConfigDir = (): string =>
  process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");

/**
 * The directory session `sessionId` ran in, from its transcript under `configDir`, or
 * `undefined` when there is no such transcript or none of its first entries names one.
 */
export const transcriptDirectory = (
  configDir: string,
  sessionId: string,
): string | undefined => {
  if (!UUID.test(sessionId)) return undefined;
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return undefined;
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = join(projects, project.name, `${sessionId}.jsonl`);
    if (!existsSync(file)) continue;
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
      for (const line of buffer
        .subarray(0, read)
        .toString("utf8")
        .split("\n")) {
        if (!line.includes('"cwd"')) continue;
        try {
          const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
          if (typeof cwd === "string" && cwd !== "") return cwd;
        } catch {
          // A line cut at the read's end: the next whole one is tried.
        }
      }
    } finally {
      closeSync(fd);
    }
    return undefined;
  }
  return undefined;
};
