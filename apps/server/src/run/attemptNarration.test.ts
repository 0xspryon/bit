/**
 * One worker attempt's conversation, replayed for the attempt transcript page (bug-forge C1):
 * the four answers a round's replay gives, every item the attempt's, and bit's own messages
 * shown by their framing rather than with the tag around them.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import {
  attemptStopMessage,
  constraintNoticeBubble,
  constraintsChangedMessage,
  END_ATTEMPT_REMINDER_BRIEF,
  END_ATTEMPT_REMINDER_TEXT,
  endAttemptReminderMessage,
  goalAgentWorkerMessage,
  operatorWorkerMessage,
  permissionNoticeBubble,
  permissionSetLines,
  reachedThroughRules,
  reportVerdictBlock,
  taskReadyMessage,
  workerPermissionsChangedMessage,
  wrapBitMessage,
} from "@bit/prompts";
import { constraintChangeLines } from "@bit/contracts";

import type { MessageEntry } from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import { HarnessResolver } from "../harness/resolver";
import { STUB_INSTANCE, stubHarness } from "../harness/stubHarness";

import {
  attemptNarration,
  BIT_ENDED_TURN_TEXT,
  SERVER_STOPPED_TURN_TEXT,
  serverStoppedRun,
} from "./attemptNarration";

type Said = Pick<MessageEntry, "type" | "text" | "error"> &
  Partial<MessageEntry>;

const filled = (entry: Said): MessageEntry => ({
  parts: [],
  model: undefined,
  at: undefined,
  ...entry,
});

const read = (
  over: {
    readonly harnessSessionId?: string | null;
    readonly harnessInstanceId?: string | null;
    readonly running?: boolean;
    readonly limit?: number;
    readonly untaken?: Parameters<typeof attemptNarration>[0]["untaken"];
    readonly endAt?: number | null;
    readonly serverStopped?: boolean;
    readonly continues?: boolean;
    readonly startedAt?: number;
    readonly endedAt?: number | null;
  },
  messages: () => Effect.Effect<readonly Said[], HarnessTransportError> = () =>
    Effect.succeed([]),
  /** Each read's options, as the harness was asked (bug-forge C4 fix 1). */
  asked: unknown[] = [],
) =>
  Effect.runPromise(
    attemptNarration({
      resolver: HarnessResolver.fromEntries([
        {
          instance: STUB_INSTANCE,
          harness: stubHarness({
            messages: (_session, options) => {
              asked.push(options);
              return Effect.map(messages(), (entries) => entries.map(filled));
            },
          }),
        },
      ]),
      attemptId: "att_1",
      harnessSessionId:
        over.harnessSessionId === undefined ? "ses_1" : over.harnessSessionId,
      harnessInstanceId:
        over.harnessInstanceId === undefined
          ? STUB_INSTANCE.instanceId
          : over.harnessInstanceId,
      running: over.running ?? false,
      ...(over.limit === undefined ? {} : { limit: over.limit }),
      ...(over.untaken === undefined ? {} : { untaken: over.untaken }),
      ...(over.endAt === undefined ? {} : { endAt: over.endAt }),
      ...(over.serverStopped === undefined
        ? {}
        : { serverStopped: over.serverStopped }),
      ...(over.continues === undefined ? {} : { continues: over.continues }),
      ...(over.startedAt === undefined ? {} : { startedAt: over.startedAt }),
      ...(over.endedAt === undefined ? {} : { endedAt: over.endedAt }),
    }),
  );

describe("an attempt the harness still holds", () => {
  test("comes back as the attempt's own chat items; its opening is not drawn (A12 W1: no start marker)", async () => {
    const brief = wrapBitMessage({
      kind: "worker-attempt",
      framing: "Test whether the cart trusts the price field.",
    });
    const answer = await read({}, () =>
      Effect.succeed([
        { type: "user", text: brief, error: undefined },
        { type: "assistant", text: "Looking at the cart.", error: undefined },
      ]),
    );
    expect(answer.source).toBe("harness");
    expect(answer.ephemeral).toBe(true);
    expect(answer.items.length).toBe(1);
    expect(answer.items.every((item) => item.attemptId === "att_1")).toBe(true);
    const said = answer.items.map((item) => item.body).join("\n");
    expect(said).not.toContain("Test whether the cart trusts the price field.");
    expect(said).not.toContain("<bit_message");
    expect(said).toContain("Looking at the cart.");
  });

  test("the operator's, the goal chat's and the planner's messages are bubbles naming their sender; bit's own requests are bit's lines (bug-forge C3, A12 W2/W3)", async () => {
    const answer = await read({}, () =>
      Effect.succeed([
        {
          type: "user",
          text: taskReadyMessage("worker-attempt"),
          error: undefined,
        },
        { type: "assistant", text: "Working.", error: undefined },
        {
          type: "user",
          // Claude Code stores steers taken together as one entry.
          text: `${goalAgentWorkerMessage("Change one memo.", true)}\n${operatorWorkerMessage("Try the memo route first.")}`,
          error: undefined,
          messageIds: ["m-goal", "m-op"],
        },
        { type: "assistant", text: "Memo route first.", error: undefined },
        {
          type: "user",
          text: endAttemptReminderMessage(END_ATTEMPT_REMINDER_BRIEF),
          error: undefined,
        },
        {
          type: "user",
          text: attemptStopMessage("premise disproven", "Stopping you now."),
          error: undefined,
        },
      ]),
    );
    expect(
      answer.items.map((item) => `${item.kind}|${item.headline}|${item.body}`),
    ).toEqual([
      "turn.reply|Reply|Working.",
      "turn.operator|Goal chat|Goal chat: Change one memo.",
      "turn.operator|You|Try the memo route first.",
      "turn.reply|Reply|Memo route first.",
      `turn.other|bit|${END_ATTEMPT_REMINDER_TEXT}`,
      "turn.operator|Planner|Planner: Stopping you now.",
    ]);
  });

  test("a constraint notice is a bubble of its own, the same text the live stream drew; one after a reopened session's opening too (ST3c, item 14)", async () => {
    const lines = constraintChangeLines(
      [],
      [{ id: "con_new", kind: "policy", rule: "No DELETE.", nodePath: null }],
    );
    const lifted = constraintChangeLines(
      [{ id: "con_old", kind: "behavioural", rule: "Slow.", nodePath: null }],
      [],
    );
    const answer = await read({}, () =>
      Effect.succeed([
        {
          type: "user",
          text: `${taskReadyMessage("worker-resume")}\n\n${constraintsChangedMessage(lifted, "reopened")}`,
          error: undefined,
        },
        { type: "assistant", text: "Working.", error: undefined },
        {
          type: "user",
          text: constraintsChangedMessage(lines),
          error: undefined,
          messageIds: ["m-con"],
        },
      ]),
    );
    expect(
      answer.items.map((item) => `${item.kind}|${item.headline}|${item.body}`),
    ).toEqual([
      `turn.operator|Constraints|${constraintNoticeBubble(lifted)}`,
      "turn.reply|Reply|Working.",
      `turn.operator|Constraints|${constraintNoticeBubble(lines)}`,
    ]);
    expect(constraintNoticeBubble(lines)).toBe(
      "Constraints: Now applies to you:\nOn the whole target:\n- [con_new · policy] No DELETE.",
    );
  });

  test("what a worker was told it may do with a reached service is a bubble with what was set, the same text the live stream drew, without the rules under it (round contexts4)", async () => {
    const lines = permissionSetLines({ target: "excluded", services: [] });
    const answer = await read({}, () =>
      Effect.succeed([
        {
          type: "user",
          text: workerPermissionsChangedMessage(
            lines,
            reachedThroughRules("worker"),
          ),
          error: undefined,
        },
      ]),
    );
    expect(answer.items.map((item) => [item.headline, item.body])).toEqual([
      ["Scope", permissionNoticeBubble(lines)],
    ]);
  });

  test("a verdict notice in a transcript from before F6c still replays as one line of bit's own, never a bubble (F6b-2, A12 W7; nothing sends one any more)", async () => {
    const line =
      "The verdict for report rpt_12 is ready; call await_report_verdict.";
    const answer = await read({}, () =>
      Effect.succeed([
        {
          type: "assistant",
          text: "Checking the pdf route.",
          error: undefined,
        },
        {
          type: "user",
          text: wrapBitMessage({
            kind: "report-verdict-notice",
            framing: line,
          }),
          error: undefined,
          messageIds: ["m-rep"],
        },
      ]),
    );
    expect(
      answer.items.map((item) => `${item.kind}|${item.headline}|${item.body}`),
    ).toEqual([
      "turn.reply|Reply|Checking the pdf route.",
      `turn.other|bit|${line}`,
    ]);
  });

  test("a verdict a fresh worker's opening told it is drawn as bit's line, the block in full; an opening that tells none is still not drawn (findings loop F6c)", async () => {
    const told = reportVerdictBlock(
      [
        {
          reportId: "rpt_12",
          verdict: "returned",
          decidedBy: "reviewer",
          notes: "Show B's session cookie.\n\nSay which role B has.",
          findingId: null,
          count: 1,
          next: "Fix what the notes below list and submit_report again.",
        },
      ],
      {
        own: false,
        because:
          "Its session could not be reopened (the harness no longer holds it), so you are told in its place.",
      },
    );
    const answer = await read({}, () =>
      Effect.succeed([
        {
          type: "user",
          text: taskReadyMessage("worker-handoff", undefined, told),
          error: undefined,
        },
        { type: "assistant", text: "Reading my task.", error: undefined },
      ]),
    );
    expect(
      answer.items.map((item) => `${item.kind}|${item.headline}|${item.body}`),
    ).toEqual([`turn.other|bit|${told}`, "turn.reply|Reply|Reading my task."]);
    expect(told).toContain(
      "VERDICT ON REPORT rpt_12: returned by the reviewer",
    );
    expect(told).toContain("Say which role B has.");

    const plain = await read({}, () =>
      Effect.succeed([
        {
          type: "user",
          text: taskReadyMessage("worker-handoff"),
          error: undefined,
        },
        { type: "assistant", text: "Reading my task.", error: undefined },
      ]),
    );
    expect(plain.items.map((item) => item.kind)).toEqual(["turn.reply"]);
  });

  test("an operator message its worker has not taken yet is drawn after the transcript as the bubble it was sent as; the ids the transcript holds are handed over (bug-forge C3 fix 2, L1)", async () => {
    let handed: readonly string[] = [];
    const answer = await read(
      {
        running: true,
        untaken: (written) =>
          Effect.sync(() => {
            handed = [...written].sort();
            return [
              {
                messageId: "m-held",
                text: "Try PATCH on the memo first.",
                acceptedAt: 1_800_000_000_000,
              },
            ];
          }),
      },
      () =>
        Effect.succeed([
          {
            type: "user",
            text: taskReadyMessage("worker-attempt"),
            error: undefined,
          },
          { type: "assistant", text: "Working.", error: undefined },
          {
            type: "user",
            text: operatorWorkerMessage("An earlier message, taken."),
            error: undefined,
            messageIds: ["m-taken"],
          },
          { type: "assistant", text: "On it.", error: undefined },
        ]),
    );
    expect(handed).toEqual(["m-taken"]);
    expect(
      answer.items.map((item) => `${item.kind}|${item.headline}|${item.body}`),
    ).toEqual([
      "turn.reply|Reply|Working.",
      "turn.operator|You|An earlier message, taken.",
      "turn.reply|Reply|On it.",
      "turn.operator|You|Try PATCH on the memo first.",
    ]);
    const held = answer.items.at(-1);
    expect(held?.id).toBe("untaken:m-held");
    expect(held?.messageIds).toEqual(["m-held"]);
    expect(held?.at).toBe(1_800_000_000_000);
    expect(held?.attemptId).toBe("att_1");
  });

  test("a long one keeps its newest items, so its ending shows, and says so (bug-forge C1 fix 1, L1)", async () => {
    const answer = await read({ limit: 2 }, () =>
      Effect.succeed([
        { type: "assistant", text: "one", error: undefined },
        { type: "assistant", text: "two", error: undefined },
        { type: "assistant", text: "the ending", error: undefined },
      ]),
    );
    expect(answer.items.map((item) => item.body)).toEqual([
      "two",
      "the ending",
    ]);
    expect(answer.truncated).toBe(true);
    expect(answer.note).toBe(
      "From Scripted harness. Shortened to the most recent 2 items.",
    );
  });
});

describe("bit's own cut after end_attempt (bug-forge C4, C3 review 3 N3)", () => {
  const STOPPED = "[Request interrupted by user for tool use]";
  const entries = (): readonly Said[] => [
    {
      type: "user",
      text: STOPPED,
      error: undefined,
      marker: "interrupted",
      at: 1_000,
    },
    { type: "assistant", text: "Ending now.", error: undefined, at: 2_000 },
    {
      type: "user",
      text: STOPPED,
      error: undefined,
      marker: "interrupted",
      at: 3_000,
    },
  ];
  const markers = (answer: Awaited<ReturnType<typeof read>>) =>
    answer.items
      .filter((item) => item.headline === "interrupted")
      .map((item) => item.body);

  test("Claude Code's interrupt marker after the worker's end reads as bit ending the turn, not as a Stop", async () => {
    const answer = await read({ endAt: 2_500 }, () =>
      Effect.succeed(entries()),
    );
    // The one before the end is a Stop like any other; the one after it is bit's.
    expect(markers(answer)).toEqual([STOPPED, BIT_ENDED_TURN_TEXT]);
  });

  test("without an end, every marker stays the harness's own words", async () => {
    const answer = await read({ endAt: null }, () => Effect.succeed(entries()));
    expect(markers(answer)).toEqual([STOPPED, STOPPED]);
  });

  test("a run the server's stop ended: its last marker, with nothing of the worker's after it, reads as the server stopping, never as a Stop (bug-forge C4 fix 1, N1)", async () => {
    const answer = await read({ serverStopped: true }, () =>
      Effect.succeed(entries()),
    );
    expect(markers(answer)).toEqual([STOPPED, SERVER_STOPPED_TURN_TEXT]);
    // The worker carried on after the last marker: that one was not the server's stop.
    const after = await read({ serverStopped: true }, () =>
      Effect.succeed([
        ...entries(),
        { type: "assistant", text: "Still here.", error: undefined, at: 4_000 },
      ]),
    );
    expect(markers(after)).toEqual([STOPPED, STOPPED]);
    // Not stopped by the server: as the harness wrote it.
    const not = await read({ serverStopped: false }, () =>
      Effect.succeed(entries()),
    );
    expect(markers(not)).toEqual([STOPPED, STOPPED]);
  });

  test("which runs the server's stop ended: interrupted, with no Stop, no end of the worker's and no wind-down that ended otherwise", () => {
    const row = {
      status: "interrupted",
      stopped_at: null,
      end_at: null,
      wind_down_end: null,
      start_refusal: null,
    };
    expect(serverStoppedRun(row)).toBe(true);
    expect(serverStoppedRun({ ...row, wind_down_end: "server_stopped" })).toBe(
      true,
    );
    expect(serverStoppedRun({ ...row, status: "uncertain" })).toBe(false);
    expect(serverStoppedRun({ ...row, stopped_at: 1 })).toBe(false);
    expect(serverStoppedRun({ ...row, end_at: 1 })).toBe(false);
    expect(serverStoppedRun({ ...row, wind_down_end: "answered" })).toBe(false);
    expect(serverStoppedRun({ ...row, start_refusal: "stopped" })).toBe(false);
  });
});

describe("a session a compaction cut (bug-forge C4 fix 1, M1)", () => {
  const SUMMARY =
    "This session is being continued from a previous conversation.";
  const cut = (): readonly Said[] => [
    {
      type: "user",
      text: SUMMARY,
      error: undefined,
      marker: "compacted",
      at: 5_000,
    },
    {
      type: "assistant",
      text: "after the compaction",
      error: undefined,
      at: 5_500,
    },
  ];

  test("the page reads the whole session, so a compaction does not drop where its part begins", async () => {
    const asked: unknown[] = [];
    await read({}, () => Effect.succeed(cut()), asked);
    expect(asked).toEqual([{ wholeSession: true }]);
  });

  test("the attempt that ran when it was compacted shows the summary, labelled as a compaction", async () => {
    const answer = await read(
      { continues: true, startedAt: 4_000, endedAt: 6_000 },
      () => Effect.succeed(cut()),
    );
    expect(
      answer.items.map(
        (item) => `${item.headline ?? item.kind}: ${item.body ?? ""}`,
      ),
    ).toEqual([`compacted: ${SUMMARY}`, "Reply: after the compaction"]);
  });

  test("one that ran before it says it was compacted away, never that its first message did not arrive", async () => {
    const answer = await read(
      { continues: true, startedAt: 1_000, endedAt: 2_000 },
      () => Effect.succeed(cut()),
    );
    expect(answer.items).toHaveLength(0);
    expect(answer.source).toBe("forgotten");
    expect(answer.note).toContain(
      "compacted this session after this attempt's part",
    );
    expect(answer.note).not.toContain("never reached");
  });
});

describe("an attempt with nothing to show says which nothing", () => {
  test("no session and running: pending; no session and settled: none", async () => {
    expect((await read({ harnessSessionId: null, running: true })).source).toBe(
      "pending",
    );
    expect((await read({ harnessSessionId: null })).source).toBe("none");
  });

  test("an empty session: pending while it runs; after, its transcript is gone, not held (bug-forge C1 fix 1, L2)", async () => {
    expect((await read({ running: true })).source).toBe("pending");
    const settled = await read({});
    expect(settled.source).toBe("forgotten");
    expect(settled.note).toContain("its transcript is gone");
    expect(settled.note).not.toContain("holds this attempt's session");
  });

  test("a session the harness deleted, or an instance not configured here: forgotten", async () => {
    const deleted = await read({}, () =>
      Effect.fail(
        new HarnessTransportError({
          operation: "messages",
          status: 404,
          tag: undefined,
          detail: "no such session",
          cause: undefined,
        }),
      ),
    );
    expect(deleted.source).toBe("forgotten");
    expect(deleted.note).toContain("no longer holds");
    const foreign = await read({ harnessInstanceId: "elsewhere" });
    expect(foreign.source).toBe("forgotten");
    expect(foreign.note).toContain("'elsewhere'");
  });
});
