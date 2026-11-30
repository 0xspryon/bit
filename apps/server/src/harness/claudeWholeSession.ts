/**
 * A Claude Code session's **whole** stored conversation, across its compactions (bug-forge C4
 * fix 1, M1).
 *
 * ## Why the SDK's read is not enough here
 *
 * `getSessionMessages` answers the conversation the CLI would carry on: it follows the chain
 * back from the newest entry, and a compaction's `compact_boundary` has no parent, so the read
 * starts at the compaction's summary. Everything before it — kept in the transcript file, line
 * for line — is not in the answer. A session that Resume reopened holds several attempts'
 * turns, and each attempt's part begins at bit's resume message in it (`sessionSlices.ts`): a
 * compaction would drop every such mark before it, and with them where each part begins.
 *
 * ## How it is read
 *
 * Through the SDK's own reader, once per compaction. The transcript's entries before the
 * k-th boundary are what the file held just before that compaction, and the SDK's read of them
 * — handed to it through its `sessionStore` option, which reads entries from a store instead of
 * the file — is the conversation as it stood then: from the previous compaction's summary (or
 * the start) to the k-th compaction. The read of the whole file is the conversation since the
 * last one. In order, they are the whole conversation, each entry turned into a
 * `SessionMessage` by the SDK exactly as a plain read turns it, with each compaction's summary
 * where it happened.
 *
 * A compaction may keep its last few messages, which the CLI re-links after the summary
 * (`compactMetadata.preservedSegment`): they are in the read before the compaction and in the
 * one after it. Kept once, where they were first said — by `uuid`, which the SDK's reads keep.
 *
 * Measured on a real 40 MB transcript with seven compactions (CLI 2.1.316–2.1.328, SDK
 * 0.3.310): the read through a store of every entry equals the SDK's file read entry for entry;
 * the eight reads hold 4 771 entries, 13 of them preserved twice; the whole conversation is
 * 4 758, in time order but for 4 entries the CLI stamped out of order itself.
 *
 * A session with no compaction is read exactly as before, by the SDK's file read.
 *
 * `sessionStore` is marked `@alpha` in SDK 0.3.310. A later SDK that drops it fails this read,
 * which the caller then gets as a transcript it cannot read; the slicing still splits a cut
 * read by time (`sessionSlices.ts`).
 */
import { readFile } from "node:fs/promises";

import {
  getSessionMessages,
  type SessionMessage,
  type SessionStore,
} from "@anthropic-ai/claude-agent-sdk";

import { transcriptFile } from "./claudeTranscriptFile";

/** The SDK's reader over entries bit hands it, rather than the file. */
const entriesStore = (entries: readonly unknown[]): SessionStore => ({
  append: () => Promise.resolve(),
  load: () => Promise.resolve(entries as never),
});

/** Whether a parsed transcript line is a compaction's boundary. */
const isCompactBoundary = (entry: unknown): boolean =>
  typeof entry === "object" &&
  entry !== null &&
  (entry as { readonly type?: unknown }).type === "system" &&
  (entry as { readonly subtype?: unknown }).subtype === "compact_boundary";

/**
 * Session `sessionId`'s whole conversation, under the config folder `configDir` (the
 * instance's `CLAUDE_CONFIG_DIR`). `dir` is the SDK's project folder, as its own read takes
 * it.
 */
export const wholeSessionMessages = async (
  sessionId: string,
  configDir: string,
  options: { readonly dir?: string | undefined } = {},
): Promise<readonly SessionMessage[]> => {
  const sdkOptions = options.dir === undefined ? {} : { dir: options.dir };
  const file = transcriptFile(configDir, sessionId);
  // No file is the SDK's own answer to give (it answers none with nothing).
  if (file === undefined) return getSessionMessages(sessionId, sdkOptions);
  const text = await readFile(file, "utf8");
  if (!text.includes('"compact_boundary"'))
    return getSessionMessages(sessionId, sdkOptions);
  const entries = text.split("\n").flatMap((line): unknown[] => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      // A line cut mid-write: the SDK's own read skips it too.
      return [];
    }
  });
  const boundaries = entries.flatMap((entry, index) =>
    isCompactBoundary(entry) ? [index] : [],
  );
  const seen = new Set<string>();
  const whole: SessionMessage[] = [];
  for (const end of [...boundaries, entries.length]) {
    const read = await getSessionMessages(sessionId, {
      sessionStore: entriesStore(entries.slice(0, end)),
    });
    for (const message of read) {
      if (seen.has(message.uuid)) continue;
      seen.add(message.uuid);
      whole.push(message);
    }
  }
  return whole;
};
