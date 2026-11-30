/**
 * The whole-session read when the SDK's store-backed read fails (bug-forge E, C4 review 2 L1):
 * it answers the plain read — from the last compaction on — rather than failing the page.
 */
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";

import { wholeSessionMessages } from "./claudeWholeSession";

const SESSION = "00000000-0000-4000-8000-0000000000e1";
const u = (n: number) =>
  `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const at = (minute: number) =>
  `2026-11-30T10:${String(minute).padStart(2, "0")}:00.000Z`;
const base = { isSidechain: false, sessionId: SESSION, version: "2.1.319" };
const user = (
  n: number,
  parent: number | null,
  minute: number,
  content: string,
  extra = {},
) => ({
  ...base,
  parentUuid: parent === null ? null : u(parent),
  type: "user",
  message: { role: "user", content },
  uuid: u(n),
  timestamp: at(minute),
  promptSource: "sdk",
  ...extra,
});
const reply = (n: number, parent: number, minute: number, text: string) => ({
  ...base,
  parentUuid: u(parent),
  type: "assistant",
  message: {
    model: "claude-haiku-4-5-20251001",
    id: `msg_e1_${String(n)}`,
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
  },
  uuid: u(n),
  timestamp: at(minute),
});
const SUMMARY = "This session is being continued from a previous conversation.";
const LINES = [
  user(1, null, 0, "before the compaction"),
  reply(2, 1, 1, "an answer before it"),
  {
    ...base,
    parentUuid: null,
    logicalParentUuid: u(2),
    type: "system",
    subtype: "compact_boundary",
    content: "Conversation compacted",
    isMeta: false,
    timestamp: at(2),
    uuid: u(3),
    level: "info",
    compactMetadata: { trigger: "manual", preTokens: 1000 },
  },
  user(4, 3, 2, SUMMARY, {
    isVisibleInTranscriptOnly: true,
    isCompactSummary: true,
    promptSource: undefined,
  }),
  reply(5, 4, 3, "an answer after it"),
];

const texts = (messages: readonly { readonly message: unknown }[]) =>
  messages.map((each) => JSON.stringify(each.message));

describe("wholeSessionMessages", () => {
  test("a store-backed read that fails answers the plain read, from the last compaction on", async () => {
    const root = await mkdtemp(join(tmpdir(), "bit-e-whole-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    try {
      const project = join(root, "projects", "-tmp-bit-e-whole-ws");
      await mkdir(project, { recursive: true });
      await writeFile(
        join(project, `${SESSION}.jsonl`),
        `${LINES.map((line) => JSON.stringify(line)).join("\n")}\n`,
      );
      process.env["CLAUDE_CONFIG_DIR"] = root;
      const plain = await getSessionMessages(SESSION, {});
      // The whole read holds the turn before the compaction; the plain read does not.
      const whole = await wholeSessionMessages(SESSION, root);
      expect(whole.length).toBeGreaterThan(plain.length);
      expect(texts(whole).join("\n")).toContain("before the compaction");
      expect(texts(plain).join("\n")).not.toContain("before the compaction");
      // An SDK whose store read rejects: the plain read, not a failure.
      const failing: typeof getSessionMessages = (sessionId, options) =>
        options?.sessionStore === undefined
          ? getSessionMessages(sessionId, options)
          : Promise.reject(new Error("store read changed shape"));
      const fallback = await wholeSessionMessages(SESSION, root, {
        read: failing,
      });
      expect(texts(fallback)).toEqual(texts(plain));
      expect(texts(fallback)[0]).toContain(SUMMARY);
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
    }
  });
});
