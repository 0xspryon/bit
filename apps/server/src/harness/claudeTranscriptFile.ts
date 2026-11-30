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
 * Reads the file a line at a time and stops at the first `cwd`: it is on the first turn's
 * entries, and a long transcript is megabytes. A first entry can itself be large — a pasted
 * attachment rides in it — so the read is bounded by {@link MAX_HEAD_BYTES}, far above any
 * first turn, rather than by a fixed head that such an entry would overrun (goal port P2
 * review: a cwd line past 256 KB read as unresumable).
 *
 * A transcript the server cannot read (permissions, an I/O error) is its own answer, with a
 * sentence: the session cannot be carried on from it, which is not the same as "the store
 * could not be asked" — retrying would read the same file the same way.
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

/** The read's step. */
const CHUNK_BYTES = 64 * 1024;

/**
 * The most of a transcript read for its `cwd`. The first entry that carries one is the first
 * turn's, so a transcript that has none within 64 MiB is not one this reader understands;
 * the bound only stops a pathological file from being read whole.
 */
export const MAX_HEAD_BYTES = 64 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The config folder the stock instance's CLI and the SDK's in-process readers use: the
 * server's own `CLAUDE_CONFIG_DIR`, else `~/.claude` — the SDK's own rule.
 */
export const defaultClaudeConfigDir = (): string =>
  process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");

/** What a session's transcript file says about where it ran. */
export type TranscriptDirectory =
  | { readonly _tag: "found"; readonly directory: string }
  /** No transcript for the session, or none of its first entries names a directory. */
  | { readonly _tag: "absent" }
  /** The transcript is there but the server cannot read it. */
  | { readonly _tag: "unreadable"; readonly sentence: string };

const ABSENT: TranscriptDirectory = { _tag: "absent" };

/** The `cwd` a whole transcript line names, or `undefined`. */
const cwdOf = (line: string): string | undefined => {
  if (!line.includes('"cwd"')) return undefined;
  try {
    const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
    return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
  } catch {
    // Not a whole entry (a file cut mid-write): the next line is tried.
    return undefined;
  }
};

/** The first `cwd` in the file's lines, reading at most `limit` bytes. */
const firstCwd = (file: string, limit: number): string | undefined => {
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    // The current line's bytes so far, kept as parts so a long line is not re-copied per chunk.
    let parts: Buffer[] = [];
    let offset = 0;
    while (offset < limit) {
      const read = readSync(
        fd,
        chunk,
        0,
        Math.min(CHUNK_BYTES, limit - offset),
        offset,
      );
      if (read === 0) break;
      offset += read;
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(10, start);
        if (newline === -1 || newline >= read) break;
        const line = Buffer.concat([
          ...parts,
          chunk.subarray(start, newline),
        ]).toString("utf8");
        parts = [];
        const cwd = cwdOf(line);
        if (cwd !== undefined) return cwd;
        start = newline + 1;
      }
      if (start < read) parts.push(Buffer.from(chunk.subarray(start, read)));
    }
    // The last line, when the file ends without a newline.
    return parts.length === 0
      ? undefined
      : cwdOf(Buffer.concat(parts).toString("utf8"));
  } finally {
    closeSync(fd);
  }
};

/**
 * Session `sessionId`'s transcript file under `configDir`, found as the SDK finds it — in any
 * project folder under `projects/`, named for the session id — or `undefined` when there is
 * none. Throws only what listing the folders throws.
 */
export const transcriptFile = (
  configDir: string,
  sessionId: string,
): string | undefined => {
  if (!UUID.test(sessionId)) return undefined;
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return undefined;
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = join(projects, project.name, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
};

/**
 * Where session `sessionId` ran, from its transcript under `configDir`: the directory, that
 * there is no transcript naming one, or that the transcript cannot be read (with a
 * sentence). `limit` is {@link MAX_HEAD_BYTES} outside tests.
 */
export const transcriptDirectory = (
  configDir: string,
  sessionId: string,
  limit: number = MAX_HEAD_BYTES,
): TranscriptDirectory => {
  if (!UUID.test(sessionId)) return ABSENT;
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return ABSENT;
  let file = projects;
  try {
    for (const project of readdirSync(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      file = join(projects, project.name, `${sessionId}.jsonl`);
      if (!existsSync(file)) continue;
      const directory = firstCwd(file, limit);
      return directory === undefined ? ABSENT : { _tag: "found", directory };
    }
  } catch (cause) {
    const code = (cause as { code?: unknown }).code;
    return {
      _tag: "unreadable",
      sentence: `session ${sessionId}'s transcript cannot be read by this server (${file}: ${typeof code === "string" ? code : String(cause)}), so it cannot be carried on`,
    };
  }
  return ABSENT;
};
