/**
 * What says that a safety filter stopped an answer (round fallback1), over what each harness
 * was seen to say of one. Claude Code's frames are the real CLI's (2.1.356) against a local
 * endpoint that answers with a refusal; Pi's messages are the real Pi's (1.11.0) against a
 * local server that replays each provider's shape. No provider's filter was provoked.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  parsePiSession,
  piMessageEntries,
  PiNarrator,
  PiTranscriptError,
} from "./piTranscript";
import {
  ClaudeCodeStops,
  SAFETY_STOP_WORDS_MAX,
  claudeCodeMessageStop,
  piMessageStop,
  saysQuotaSpent,
} from "./safetyStop";

interface Recorded {
  readonly case: "immediate" | "mid" | "twice";
  readonly from: "live" | "stored";
  readonly entry: { readonly type: string; readonly message?: unknown };
}
const RECORDED = readFileSync(
  join(import.meta.dir, "testdata", "claude-code-frames", "safety-stops.jsonl"),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Recorded);
const recorded = (which: Recorded["case"], from: Recorded["from"]) =>
  RECORDED.filter((each) => each.case === which && each.from === from).map(
    (each) => each.entry,
  );
const liveStops = (frames: readonly unknown[]) => {
  const stops = new ClaudeCodeStops();
  return frames.flatMap((frame) => stops.read(frame) ?? []);
};

const NOTICE =
  "Opus 5.5's safeguards stopped the response above · continuing once with that noted";
const WHY = "This request was declined by the shop's test policy. (cyber)";

describe("Claude Code, live", () => {
  test("a stop at once and one mid-answer are each seen, though the turn ends in success", () => {
    for (const which of ["immediate", "mid"] as const) {
      const frames = recorded(which, "live");
      expect(frames.at(-1)).toMatchObject({
        type: "result",
        subtype: "success",
        stop_reason: "end_turn",
      });
      expect(liveStops(frames)).toEqual([NOTICE]);
    }
  });

  test("stopped again: the CLI's switch to another model and its giving up are a stop each, with the provider's reason", () => {
    expect(liveStops(recorded("twice", "live"))).toEqual([NOTICE, WHY, WHY]);
  });

  test("a result that counts a stop no frame marked is one; the next turn does not count it again", () => {
    const result = (over: object) => ({
      type: "result",
      subtype: "success",
      stop_reason: "end_turn",
      ...over,
    });
    expect(
      liveStops([result({ safety_stops: 1 }), result({ safety_stops: 1 })]),
    ).toHaveLength(1);
    expect(liveStops([result({ stop_reason: "refusal" })])).toHaveLength(1);
    expect(liveStops([result({ safety_stops: 0 }), result({})])).toEqual([]);
  });

  test("an ordinary answer, an agent that declines in words, another error and a sub-agent's stop are none", () => {
    expect(
      liveStops([
        { type: "system", subtype: "informational", content: "Tip: …" },
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            stop_reason: "end_turn",
            content: [{ type: "text", text: "I can't help with that part." }],
          },
        },
        {
          type: "assistant",
          error: "rate_limit",
          message: { stop_reason: "stop_sequence", content: [] },
        },
        {
          type: "assistant",
          parent_tool_use_id: "toolu_1",
          message: { stop_reason: "refusal", content: [] },
        },
      ]),
    ).toEqual([]);
  });
});

// The real CLI (2.1.356), a sub-agent refused by a local endpoint: these are the frames that
// matter of what it sent (`bit_evidence/fallback1-review1/subagent-*.txt`).
describe("Claude Code, a sub-agent's stop", () => {
  const started = {
    type: "system",
    subtype: "task_started",
    task_type: "local_agent",
    tool_use_id: "toolu_1",
  };
  const success = {
    type: "result",
    subtype: "success",
    stop_reason: "end_turn",
    safety_stops: 1,
  };

  test("the result counts it and no frame says whose it was: not the main agent's, in this turn or a later one", () => {
    expect(
      liveStops([started, success, { ...success, safety_stops: 3 }]),
    ).toEqual([]);
  });

  test("a sub-agent that fell back to another model is not the main agent's stop; the same without that scope is", () => {
    const fellBack = {
      type: "system",
      subtype: "model_refusal_fallback",
      content: "Switched to another model.",
    };
    expect(liveStops([{ ...fellBack, scope: "local" }])).toEqual([]);
    expect(liveStops([fellBack])).toEqual(["Switched to another model."]);
  });

  test("the main agent's own stop is still seen in a session that used one", () => {
    expect(
      liveStops([started, success, ...recorded("immediate", "live")]),
    ).toEqual([NOTICE]);
    expect(
      liveStops([started, { ...success, stop_reason: "refusal" }]),
    ).toHaveLength(1);
  });
});

describe("Claude Code, stored", () => {
  const stored = (which: Recorded["case"]) =>
    recorded(which, "stored").map((entry) =>
      claudeCodeMessageStop(entry.message),
    );
  test("a cut answer and the last word of a refused turn say so; a stop at once leaves nothing", () => {
    expect(stored("mid")).toEqual([undefined, WHY, undefined]);
    expect(stored("twice")).toEqual([undefined, WHY]);
    expect(stored("immediate")).toEqual([undefined, undefined]);
  });
});

const FLAGGED =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
describe("Pi", () => {
  const cases: {
    readonly what: string;
    readonly message: Parameters<typeof piMessageStop>[0];
    readonly stopped: boolean;
    /** What the operator reads, where it is not the error as Pi gives it. */
    readonly words?: string;
  }[] = [
    {
      what: "OpenAI's HTTP 400",
      message: {
        stopReason: "error",
        errorMessage: `OpenAI API error (400): {"message":"${FLAGGED}","code":"cyber_policy"}`,
      },
      stopped: true,
      words: FLAGGED,
    },
    {
      what: "a body that cannot be read",
      message: { stopReason: "error", errorMessage: '400: {"code":"1301",' },
      stopped: true,
    },
    {
      what: "OpenAI's sentence with the code dropped",
      message: { stopReason: "error", errorMessage: FLAGGED },
      stopped: true,
    },
    {
      what: "a failed response",
      message: {
        stopReason: "error",
        rawStopReason: "failed",
        errorMessage: `cyber_policy: ${FLAGGED}`,
      },
      stopped: true,
    },
    {
      what: "an incomplete one",
      message: {
        stopReason: "error",
        rawStopReason: "incomplete.content_filter",
        errorMessage: "Response incomplete: content_filter",
      },
      stopped: true,
    },
    ...["sensitive", "content_filter"].map((word) => ({
      what: `z.ai's finish reason ${word}`,
      message: {
        stopReason: "error",
        rawStopReason: word,
        errorMessage: `Provider finish_reason: ${word}`,
      },
      stopped: true,
    })),
    {
      what: "z.ai's code 1301",
      message: {
        stopReason: "error",
        errorMessage:
          '400: {"code":"1301","message":"System detected potentially unsafe or sensitive content in input or generation."}',
      },
      stopped: true,
      words:
        "System detected potentially unsafe or sensitive content in input or generation.",
    },
    {
      what: "a Claude refusal with a reason of its own",
      message: {
        stopReason: "error",
        rawStopReason: "refusal",
        errorMessage: "Declined by policy.",
      },
      stopped: true,
    },
    {
      what: "a decline in words",
      message: { stopReason: "stop", rawStopReason: "completed" },
      stopped: false,
    },
    {
      what: "a rate limit",
      message: {
        stopReason: "error",
        errorMessage: '429: {"code":"1302","message":"Rate limit reached"}',
      },
      stopped: false,
    },
    {
      what: "an ordinary error with the word in it",
      message: {
        stopReason: "error",
        errorMessage: "400: header names are case-sensitive",
      },
      stopped: false,
    },
    {
      what: "a request id that holds the number",
      message: {
        stopReason: "error",
        errorMessage: "500: request 1301 failed",
      },
      stopped: false,
    },
  ];
  for (const each of cases)
    test(`${each.what}: ${each.stopped ? "stopped" : "not a stop"}`, () => {
      const said = piMessageStop(each.message);
      expect(said !== undefined).toBe(each.stopped);
      if (each.stopped)
        expect(said).toBe(each.words ?? each.message.errorMessage ?? "");
    });

  const message = {
    role: "assistant",
    content: [{ type: "text", text: "Let me look at" }],
    provider: "zai",
    model: "glm-5.3",
    stopReason: "error",
    rawStopReason: "sensitive",
    errorMessage: "Provider finish_reason: sensitive",
  };
  test("the run's error carries it live, and the entry on a replay", () => {
    const narrator = new PiNarrator("p", {
      taken: () => undefined,
      window: () => undefined,
    });
    const live = [
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message },
      { type: "agent_end", willRetry: false },
    ].flatMap((event) => narrator.narrate(event, 0));
    expect(
      live.flatMap((entry) =>
        entry.safetyStop === undefined
          ? []
          : [[entry.detail._tag, entry.safetyStop]],
      ),
    ).toEqual([["error", "Provider finish_reason: sensitive"]]);
    const file = parsePiSession(
      [
        { type: "session", version: 3, id: "s", timestamp: "", cwd: "/tmp" },
        {
          type: "message",
          id: "a",
          parentId: null,
          timestamp: "2026-11-10T10:00:01.000Z",
          message,
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "test.jsonl",
    );
    if (file instanceof PiTranscriptError) throw file;
    expect(
      piMessageEntries(file, {
        reader: undefined as never,
        steerIds: () => undefined,
      }).map((entry) => [entry.text, entry.safetyStop]),
    ).toEqual([["Let me look at", "Provider finish_reason: sensitive"]]);
  });
});

test("a long reason is cut, on one line", () => {
  const said =
    piMessageStop({
      stopReason: "error",
      errorMessage: `cyber_policy:\n${"word ".repeat(400)}`,
    }) ?? "";
  expect(said.length).toBeLessThanOrEqual(SAFETY_STOP_WORDS_MAX);
  expect(said).toEndWith("…");
  expect(said).not.toContain("\n");
});

test("a spent quota and a rate limit read as one, on both harnesses; another error does not", () => {
  for (const error of [
    '429: {"code":"1308","message":"Usage limit reached for 5 hour."}',
    "You've hit your session limit · resets 3pm",
    "OpenAI API error (429): insufficient_quota",
    "Your credit balance is too low",
  ])
    expect(saysQuotaSpent(error)).toBe(true);
  for (const error of ["500: internal error", "the CLI exited with code 3"])
    expect(saysQuotaSpent(error)).toBe(false);
});
