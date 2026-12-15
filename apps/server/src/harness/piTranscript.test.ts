import { describe, expect, test } from "bun:test";

import type { HarnessNarration } from "./agentHarness";
import { attachmentReader } from "./attachments";
import {
  PI_INTERRUPT_MARKER_TEXT,
  PI_STOPPED_REPLAY_TEXT,
  PiNarrator,
  PiTranscriptError,
  lastMeasuredCall,
  parsePiSession,
  piCompactionId,
  piMessageEntries,
  retryCategory,
  retryStatus,
  sessionName,
  type PiSessionFile,
} from "./piTranscript";

const header = (version: number | "absent" = 3) =>
  JSON.stringify({
    type: "session",
    ...(version === "absent" ? {} : { version }),
    id: "s1",
    timestamp: "2026-11-10T10:00:00.000Z",
    cwd: "/work",
  });

let next = 0;
const entry = (
  parentId: string | null,
  body: Record<string, unknown>,
  id = `e${String((next += 1))}`,
) => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-11-10T10:00:01.000Z",
  ...body,
});

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const assistant = (
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "zai",
  model: "glm-5.3-flash",
  usage: usage(100, 10),
  stopReason: "stop",
  timestamp: 1,
  ...extra,
});

const file = (lines: readonly unknown[]): string =>
  [header(), ...lines.map((line) => JSON.stringify(line))].join("\n");

const parsed = (text: string): PiSessionFile => {
  const result = parsePiSession(text, "test.jsonl");
  if (result instanceof PiTranscriptError) throw result;
  return result;
};

const replayOf = (text: string) =>
  piMessageEntries(parsed(text), {
    reader: attachmentReader({ uploadsFolder: undefined }),
    steerIds: () => undefined,
  });

describe("parsePiSession", () => {
  test("refuses a session file of another version, naming it", () => {
    for (const version of ["absent", 2, 4] as const) {
      const result = parsePiSession(header(version), "old.jsonl");
      expect(result instanceof PiTranscriptError).toBe(true);
      expect((result as PiTranscriptError).detail).toContain(
        `version ${String(version === "absent" ? 1 : version)} Pi session`,
      );
    }
  });

  test("tolerates a cut last line, and nothing else", () => {
    const good = entry(null, {
      message: { role: "user", content: "hi", timestamp: 1 },
    });
    const ok = parsePiSession(
      `${header()}\n${JSON.stringify(good)}\n{"type":"mess`,
      "x",
    );
    expect(ok instanceof PiTranscriptError).toBe(false);
    const broken = parsePiSession(
      `${header()}\n{"type":"mess\n${JSON.stringify(good)}`,
      "x",
    );
    expect(broken instanceof PiTranscriptError).toBe(true);
  });
});

describe("piMessageEntries", () => {
  test("reads the active branch only, oldest first", () => {
    const root = entry(
      null,
      { message: { role: "user", content: "first", timestamp: 1 } },
      "a",
    );
    const abandoned = entry(
      "a",
      { message: assistant([{ type: "text", text: "old branch" }]) },
      "b",
    );
    const kept = entry(
      "a",
      { message: assistant([{ type: "text", text: "new branch" }]) },
      "c",
    );
    const replay = replayOf(file([root, abandoned, kept]));
    expect(replay.map((each) => each.text)).toEqual(["first", "new branch"]);
  });

  test("leaves out a retried call's failed attempts, and keeps the last error", () => {
    const user = entry(
      null,
      { message: { role: "user", content: "go", timestamp: 1 } },
      "u",
    );
    const failed = entry(
      "u",
      {
        message: assistant([], {
          stopReason: "error",
          errorMessage: "429: first",
          usage: usage(0, 0),
        }),
      },
      "f1",
    );
    const edit = {
      type: "context_edit",
      id: "x1",
      parentId: "f1",
      timestamp: "2026-11-10T10:00:02.000Z",
      targetId: "f1",
      replacement: null,
    };
    const last = entry(
      "x1",
      {
        message: assistant([], {
          stopReason: "error",
          errorMessage: "429: last",
          usage: usage(0, 0),
        }),
      },
      "f2",
    );
    const replay = replayOf(file([user, failed, edit, last]));
    expect(replay.map((each) => each.error)).toEqual([undefined, "429: last"]);
  });

  test("a stopped call is the interrupt marker, after what it had written", () => {
    const user = entry(
      null,
      { message: { role: "user", content: "go", timestamp: 1 } },
      "u",
    );
    const cut = entry(
      "u",
      {
        message: assistant([{ type: "text", text: "half a rep" }], {
          stopReason: "aborted",
          errorMessage: "This operation was aborted",
        }),
      },
      "a",
    );
    const replay = replayOf(file([user, cut]));
    expect(replay.map((each) => [each.type, each.marker, each.error])).toEqual([
      ["user", undefined, undefined],
      ["assistant", undefined, undefined],
      ["user", "interrupted", undefined],
    ]);
    expect(replay[1]?.text).toBe("half a rep");
    // The file cannot say who cut the turn, so the replay does not claim the operator did.
    expect(replay[2]?.text).toBe(PI_STOPPED_REPLAY_TEXT);
    expect(PI_STOPPED_REPLAY_TEXT).not.toBe(PI_INTERRUPT_MARKER_TEXT);
  });

  test("tool calls and results are parts, and a compaction is its summary", () => {
    const user = entry(
      null,
      {
        message: {
          role: "user",
          content: [{ type: "text", text: "go" }],
          timestamp: 1,
        },
      },
      "u",
    );
    const call = entry(
      "u",
      {
        message: assistant([
          { type: "thinking", thinking: "hmm" },
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: { command: "ls" },
          },
        ]),
      },
      "a",
    );
    const result = entry(
      "a",
      {
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          content: [{ type: "text", text: "file.txt" }],
          isError: false,
          timestamp: 2,
        },
      },
      "r",
    );
    const compaction = {
      type: "compaction",
      id: "k",
      parentId: "r",
      timestamp: "2026-11-10T10:00:03.000Z",
      summary: "We listed files.",
      firstKeptEntryId: "r",
      tokensBefore: 1000,
    };
    const replay = replayOf(file([user, call, result, compaction]));
    expect(replay[1]?.parts).toEqual([
      { _tag: "thinking", text: "hmm", model: "zai/glm-5.3-flash" },
      {
        _tag: "toolCall",
        callId: "c1",
        tool: "bash",
        input: '{"command":"ls"}',
        model: "zai/glm-5.3-flash",
      },
    ]);
    expect(replay[2]?.parts).toEqual([
      {
        _tag: "toolResult",
        callId: "c1",
        tool: "bash",
        output: "file.txt",
        failed: false,
      },
    ]);
    expect(replay[3]).toMatchObject({
      type: "user",
      marker: "compacted",
      text: "We listed files.",
    });
    // After a compaction the last call no longer measures the window.
    expect(
      lastMeasuredCall(parsed(file([user, call, result, compaction])))?.after,
    ).toBe(true);
    expect(
      lastMeasuredCall(parsed(file([user, call, result])))?.usage.input,
    ).toBe(100);
  });

  test("names the session by its newest session_info", () => {
    const first = {
      type: "session_info",
      id: "n1",
      parentId: null,
      timestamp: "t",
      name: "one",
    };
    const second = {
      type: "session_info",
      id: "n2",
      parentId: "n1",
      timestamp: "t",
      name: "two",
    };
    expect(sessionName(parsed(file([first, second])).entries)).toBe("two");
  });

  test("an assistant entry carries the loadout in force when it was written, and none before the first (Follow-ups M, item 5)", () => {
    const before = entry(
      null,
      { message: assistant([{ type: "text", text: "no loadout yet" }]) },
      "p",
    );
    const start = entry(
      "p",
      {
        message: {
          role: "system",
          toolsAdded: [
            { name: "read" },
            { name: "tool_search" },
            { name: "bit-mcp__record" },
          ],
          timestamp: 1,
        },
      },
      "s1",
    );
    const first = entry(
      "s1",
      { message: assistant([{ type: "text", text: "one" }]) },
      "x1",
    );
    const loaded = entry(
      "x1",
      {
        message: {
          role: "system",
          toolsAdded: [{ name: "mcp__caido__caido_get_request" }],
          toolsRemoved: [{ name: "read" }],
          timestamp: 2,
        },
      },
      "s2",
    );
    const second = entry(
      "s2",
      { message: assistant([{ type: "text", text: "two" }]) },
      "x2",
    );
    const replay = replayOf(file([before, start, first, loaded, second]));
    expect(replay.map((each) => each.text)).toEqual([
      "no loadout yet",
      "one",
      "two",
    ]);
    expect(replay[0]?.offered).toBeUndefined();
    expect([...(replay[1]?.offered ?? [])].sort()).toEqual([
      "bit-mcp__record",
      "read",
      "tool_search",
    ]);
    expect([...(replay[2]?.offered ?? [])].sort()).toEqual([
      "bit-mcp__record",
      "mcp__caido__caido_get_request",
      "tool_search",
    ]);
  });
});

describe("PiNarrator", () => {
  const narrator = () =>
    new PiNarrator("p", {
      taken: (text) => (text === "steer" ? ["m1"] : undefined),
      window: () => 200_000,
    });
  const run = (
    subject: PiNarrator,
    events: readonly Record<string, unknown>[],
  ): HarnessNarration[] =>
    events.flatMap((event) =>
      subject.narrate(event as { type: string } & Record<string, unknown>, 0),
    );

  test("a retried refusal is a retry line, and only the final failure is the run's error", () => {
    const failedCall = [
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_end",
        message: assistant([], {
          stopReason: "error",
          errorMessage: "429: slow down",
          usage: usage(0, 0),
        }),
      },
    ];
    const seen = run(narrator(), [
      { type: "agent_start" },
      ...failedCall,
      { type: "agent_end", willRetry: true },
      {
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: "429: slow down",
      },
      ...failedCall,
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: false },
    ]);
    expect(seen.map((each) => each.detail._tag)).toEqual([
      "retry",
      "error",
      "opaque",
    ]);
    expect(seen[0]?.detail).toEqual({
      _tag: "retry",
      attempt: 1,
      maxRetries: 3,
      delayMs: 2000,
      status: 429,
      error: "rate_limit",
    });
    expect(seen.at(-1)?.outcome).toBe("failed");
  });

  test("a block cut by a Stop is finished from the stored message, then the marker and the outcome", () => {
    const seen = run(narrator(), [
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "half",
        },
      },
      {
        type: "message_end",
        message: assistant([{ type: "text", text: "half" }], {
          stopReason: "aborted",
          usage: usage(0, 0),
        }),
      },
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: true },
    ]);
    expect(seen.map((each) => each.detail._tag)).toEqual([
      "delta",
      "reply",
      "marker",
      "opaque",
    ]);
    expect(seen[1]?.detail).toMatchObject({
      _tag: "reply",
      text: "half",
      blockId: "p-1:0",
    });
    expect(seen.at(-1)?.outcome).toBe("interrupted");
  });

  test("a steer Pi took is named; the opening message is not", () => {
    const seen = run(narrator(), [
      {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "opening" }] },
      },
      {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "steer" }] },
      },
    ]);
    expect(seen.map((each) => each.detail)).toEqual([
      { _tag: "taken", messageIds: ["m1"] },
    ]);
  });

  /* ── A compaction (findings loop PC) ───────────────────────────────────────── */

  const call = [
    { type: "message_start", message: { role: "assistant" } },
    {
      type: "message_end",
      message: assistant([{ type: "text", text: "Working." }]),
    },
  ];
  const compaction = (more: Record<string, unknown> = {}) => ({
    type: "compaction_end",
    reason: "threshold",
    aborted: false,
    willRetry: false,
    result: {
      summary: "We listed files.",
      firstKeptEntryId: "9456d8fe",
      tokensBefore: 17_534,
      estimatedTokensAfter: 4_191,
    },
    ...more,
  });

  test("a compaction between a run's turns is one marker with its summary, an id of its own and Pi's reason, then the meter's new figure", () => {
    const seen = run(narrator(), [
      { type: "agent_start" },
      ...call,
      compaction(),
    ]).filter(
      (each) => each.detail._tag === "marker" || each.detail._tag === "usage",
    );
    expect(seen.map((each) => each.detail)).toEqual([
      // The call's own measurement.
      {
        _tag: "usage",
        callId: expect.any(String),
        promptTokens: 100,
        outputTokens: 10,
        contextLimit: 200_000,
        model: "zai/glm-5.3-flash",
        compactionAt: expect.any(Number),
      },
      {
        _tag: "marker",
        marker: "compacted",
        text: "We listed files.",
        // Mid-run: a turn is running, so no `idle`.
        compaction: { id: "9456d8fe:17534", trigger: "threshold" },
      },
      // What Pi says the conversation holds now, as no call's measurement.
      {
        _tag: "usage",
        callId: "compaction:9456d8fe:17534",
        promptTokens: 4_191,
        outputTokens: 0,
        contextLimit: 200_000,
        model: "zai/glm-5.3-flash",
        compactionAt: expect.any(Number),
      },
    ]);
  });

  test("the same event read again names the same compaction; another one names another", () => {
    expect(
      piCompactionId({ firstKeptEntryId: "9456d8fe", tokensBefore: 17_534 }),
    ).toBe("9456d8fe:17534");
    expect(
      piCompactionId({ firstKeptEntryId: "9456d8fe", tokensBefore: 17_534 }),
    ).toBe(
      piCompactionId({ firstKeptEntryId: "9456d8fe", tokensBefore: 17_534 }),
    );
    expect(
      piCompactionId({ firstKeptEntryId: "0a1b2c3d", tokensBefore: 31_002 }),
    ).not.toBe("9456d8fe:17534");
    // An event that carries neither still gets an id, never an exception.
    expect(piCompactionId({})).toBe("none:unknown");
  });

  test("a compaction after the run's end — after agent_end, before agent_settled — says no turn is running", () => {
    const seen = run(narrator(), [
      { type: "agent_start" },
      ...call,
      { type: "agent_end", willRetry: false },
      compaction({ reason: "manual" }),
      { type: "agent_settled", aborted: false },
    ]);
    const marker = seen.find((each) => each.detail._tag === "marker")?.detail;
    expect(marker).toMatchObject({
      marker: "compacted",
      compaction: { id: "9456d8fe:17534", trigger: "manual", idle: true },
    });
    // A run Pi retries is not over: its compaction is mid-run.
    const retried = run(narrator(), [
      { type: "agent_start" },
      ...call,
      { type: "agent_end", willRetry: true },
      compaction({ reason: "overflow" }),
    ]);
    expect(
      retried.find((each) => each.detail._tag === "marker")?.detail,
    ).toMatchObject({
      compaction: { id: "9456d8fe:17534", trigger: "overflow" },
    });
    expect(
      (
        retried.find((each) => each.detail._tag === "marker")?.detail as
          { compaction?: { idle?: boolean } } | undefined
      )?.compaction?.idle,
    ).toBeUndefined();
  });

  test("a compaction while a prompt is on its way in is that run's, not an idle one: before the first agent_start, and between two runs (PC fix 1, PC-1)", () => {
    const idleOf = (seen: readonly HarnessNarration[]) =>
      (
        seen.find((each) => each.detail._tag === "marker")?.detail as
          { compaction?: { idle?: boolean } } | undefined
      )?.compaction?.idle;
    let inFlight = true;
    const prompted = () =>
      new PiNarrator("p", {
        taken: () => undefined,
        window: () => 200_000,
        promptInFlight: () => inFlight,
      });
    // A reopened session over its threshold: Pi compacts inside the prompt, before the
    // run's `agent_start` (measured, Pi 1.6.1).
    expect(idleOf(run(prompted(), [compaction()]))).toBeUndefined();
    // The same between two runs: the first is over, the second's prompt is in flight.
    expect(
      idleOf(
        run(prompted(), [
          { type: "agent_start" },
          ...call,
          { type: "agent_end", willRetry: false },
          { type: "agent_settled", aborted: false },
          compaction(),
        ]),
      ),
    ).toBeUndefined();
    // With no prompt in flight the same two are idle, as before.
    inFlight = false;
    expect(idleOf(run(prompted(), [compaction()]))).toBe(true);
    expect(
      idleOf(
        run(prompted(), [
          { type: "agent_start" },
          ...call,
          { type: "agent_end", willRetry: false },
          compaction(),
        ]),
      ),
    ).toBe(true);
    // A narrator told nothing of prompts keeps the old reading.
    expect(idleOf(run(narrator(), [compaction()]))).toBe(true);
  });

  test("a compaction that did not happen says nothing, and one with no size estimate moves no meter", () => {
    // "Nothing to compact", an aborted one: no result at all (measured).
    expect(
      run(narrator(), [
        { type: "agent_start" },
        {
          type: "compaction_end",
          reason: "manual",
          aborted: false,
          willRetry: false,
          errorMessage:
            "Compaction failed: Nothing to compact (session too small)",
        },
      ]),
    ).toEqual([]);
    const seen = run(narrator(), [
      { type: "agent_start" },
      {
        type: "compaction_end",
        reason: "threshold",
        result: { summary: "Short.", firstKeptEntryId: "aa", tokensBefore: 9 },
      },
    ]);
    expect(seen.map((each) => each.detail._tag)).toEqual(["marker"]);
  });

  test("retry statuses read as categories", () => {
    expect(retryStatus("429: {…}")).toBe(429);
    expect(retryStatus("terminated")).toBe(null);
    expect(retryCategory(503)).toBe("server_error");
    expect(retryCategory(null)).toBe("unknown");
  });
});
