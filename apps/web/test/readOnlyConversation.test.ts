/**
 * The read-only mount (A6 chat generalisation, slice 2): one session's transcript from a
 * replay plus live frames, the shape a worker attempt's "Worker transcript" (A9 H4b) and a
 * planner stage (A9 H3) need — here a worker attempt, routed by `attemptId`.
 */
import { describe, expect, test } from "bun:test";

import type { LiveItem } from "@bit/contracts";

import type { ConversationReplayView } from "../src/lib/conversationChat";
import { readOnlyChat, readOnlyGroups } from "../src/lib/readOnlyConversation";
import { AT, liveItem, replayItem } from "./fakeServer";

const ATTEMPT = "att_1";

const replay = (items: readonly LiveItem[]): ConversationReplayView => ({
  source: "harness",
  note: "From the harness.",
  truncated: false,
  items,
  queued: [],
  question: null,
  at: AT,
  continuation: "refused",
  refusal: { reason: "attempt_over", detail: "The attempt is over." },
});

/** A live frame, published at `n` in this process's activity order. */
const live = (n: number, body: string, attemptId: string): LiveItem => ({
  ...replayItem(n, "turn.reply", body, { attemptId }),
  id: `activity:${String(n)}`,
  blockId: `blk_${String(n)}`,
});

const shown = (groups: ReturnType<typeof readOnlyGroups>): string =>
  JSON.stringify(groups);

describe("a read-only transcript from a replay and the live feed", () => {
  const replayed = replay([
    replayItem(0, "turn.operator", "Which account wins?", {
      attemptId: ATTEMPT,
    }),
    replayItem(1, "turn.reply", "Reading the handler.", {
      attemptId: ATTEMPT,
      blockId: "blk_2",
    }),
  ]);
  const source = {
    replay: { view: replayed, floor: 3 },
    conversationId: ATTEMPT,
    routeOf: (item: LiveItem) => item.attemptId,
    working: true,
    agent: "worker",
    live: [
      // Published before the replay was asked for: below the floor, so not twice.
      live(1, "Reading the handler.", ATTEMPT),
      // Its last frame published **after** the floor (the settled re-read landed first),
      // but the replay holds its block: the replay's, so not twice either.
      { ...live(4, "Reading the handler.", ATTEMPT), blockId: "blk_2" },
      // After the floor: the live tail.
      live(5, "The token wins over the header.", ATTEMPT),
      // Another attempt's words on the same target.
      live(6, "Somebody else's attempt.", "att_2"),
    ],
  };

  test("joins the live tail after the replay, once, and only this attempt's", () => {
    const text = shown(readOnlyGroups(source));
    expect(text).toContain("Which account wins?");
    expect(text.split("Reading the handler.").length - 1).toBe(1);
    expect(text).toContain("The token wins over the header.");
    expect(text).not.toContain("Somebody else's attempt.");
  });

  test("is loading until the replay answers, and then is the replay", () => {
    const loading = readOnlyGroups({ ...source, replay: undefined, live: [] });
    expect(shown(loading)).not.toContain("Which account wins?");
    const idle = readOnlyGroups({ ...source, working: false, live: [] });
    expect(shown(idle)).toContain("Reading the handler.");
  });

  test("is a closed thread: its sentence in the box, the marker over it, Stop only if offered", () => {
    let stops = 0;
    const words = {
      working: "The worker is working.",
      copyReply: "",
      stopTurn: "",
      stopBackground: "",
      messageLabel: "",
      sendLabel: "",
      sendTitle: "",
      sendQueuedTitle: "",
      countTitle: "",
      elapsedLead: "Running for",
      questionsAsked: () => "",
    };
    const chat = readOnlyChat({
      groups: () => readOnlyGroups(source),
      label: "Worker transcript",
      empty: "",
      closed: "The prompt is the intent's question.",
      marker: () => "Given: the intent and its conditions.",
      turn: () => ({
        working: true,
        background: false,
        stopping: false,
        since: AT,
      }),
      stop: () => {
        stops += 1;
      },
      words,
      footer: () => ({ agent: "Worker", model: "probe/model" }),
    });
    expect(chat.composer).toEqual({
      closed: "The prompt is the intent's question.",
    });
    expect(chat.note).toBe("Given: the intent and its conditions.");
    expect(chat.question).toBeUndefined();
    chat.stop?.();
    expect(stops).toBe(1);
    expect(shown(chat.groups)).toContain("The token wins over the header.");
    const unstoppable = readOnlyChat({
      groups: () => [],
      label: "Stage",
      empty: "",
      closed:
        "The planner can't be prompted. To redirect it, ask the goal agent in Chat.",
      turn: () => ({ working: false, background: false, stopping: false }),
      words,
      footer: () => ({ agent: "Planner", model: "" }),
    });
    expect(unstoppable.stop).toBeUndefined();
    expect(unstoppable.note).toBe("");
  });
});

describe("a finished attempt reloaded (bug-forge C1 fix 1, M2)", () => {
  /** A record of this attempt, from the record channel, committed at `AT + ms`. */
  const record = (n: number, kind: string, headline: string, ms: number) =>
    liveItem({
      id: `record:evt-${String(n)}`,
      sequence: n,
      kind,
      headline,
      body: headline,
      at: AT + ms,
      attemptId: ATTEMPT,
      outcome: null,
    });
  const at = (ms: number) => ({ attemptId: ATTEMPT, at: AT + ms });
  // The harness's copy: the brief, a call that recorded an observation, its result, the
  // reply that ended it. Times are the entries' own.
  const replayed = replay([
    replayItem(0, "turn.other", "Your task is ready.", {
      ...at(1_000),
      headline: "user",
    }),
    replayItem(1, "tool.call", "", {
      ...at(2_000),
      tool: "mcp__bit__record_observation",
      toolName: "record_observation",
      callId: "call_1",
    }),
    replayItem(2, "tool.result", "{}", {
      ...at(4_000),
      tool: "mcp__bit__record_observation",
      toolName: "record_observation",
      callId: "call_1",
    }),
    replayItem(3, "turn.reply", "The role field is trusted.", at(5_000)),
  ]);
  // The record feed delivers the attempt's records on page load, before any narration,
  // in the store's order: what drew them all above the conversation.
  const records = [
    record(1, "attempt.started", "Run started", 0),
    record(2, "observation.recorded", "Observation recorded", 3_000),
    record(3, "attempt.settled", "Run settled", 6_000),
  ];
  const order = (groups: ReturnType<typeof readOnlyGroups>): string[] =>
    groups.flatMap((group) => group.rows.map((row) => row.item.id));

  test("draws its records where they happened, not above the conversation", () => {
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: false,
      agent: "worker",
      live: records,
    });
    const ids = order(groups);
    // Run started first, then the brief; the observation between its call and the reply;
    // Run settled last.
    expect(ids[0]).toBe("record:evt-1");
    expect(ids.indexOf("record:evt-1")).toBeLessThan(ids.indexOf("replay:0"));
    expect(ids.indexOf("record:evt-2")).toBeGreaterThan(
      ids.indexOf("replay:1"),
    );
    expect(ids.indexOf("record:evt-2")).toBeLessThan(ids.indexOf("replay:3"));
    expect(ids.at(-1)).toBe("record:evt-3");
    expect(ids.filter((id) => id.startsWith("record:"))).toHaveLength(3);
  });

  test("a running attempt's live records join the live tail by time too", () => {
    const tail = (n: number, body: string, ms: number): LiveItem => ({
      ...replayItem(n, "turn.reply", body, at(ms)),
      id: `activity:${String(n)}`,
      blockId: `blk_live_${String(n)}`,
    });
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: true,
      agent: "worker",
      live: [
        records[0] as LiveItem,
        records[1] as LiveItem,
        tail(11, "Checking the header too.", 7_000),
        record(4, "asset.tested", "Asset tested", 8_000),
        tail(12, "Done with the header.", 9_000),
      ],
    });
    const ids = order(groups);
    expect(ids.indexOf("replay:3")).toBeLessThan(ids.indexOf("activity:11"));
    expect(ids.indexOf("activity:11")).toBeLessThan(
      ids.indexOf("record:evt-4"),
    );
    expect(ids.indexOf("record:evt-4")).toBeLessThan(
      ids.indexOf("activity:12"),
    );
  });

  /**
   * Bug-forge C1 fix 2, M1: on a busy target the live window (the newest 500 feed items)
   * holds none of an older attempt's records. The server's own read of them is what places
   * Run started, the observation and Run settled, in order.
   */
  test("draws the server's records when the live window holds none of them", () => {
    const other = liveItem({
      id: "record:evt-900",
      sequence: 900,
      kind: "intent.added",
      headline: "Intent added",
      body: "Somebody else's intent.",
      at: AT + 60_000,
      attemptId: null,
      outcome: null,
    });
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: false,
      agent: "worker",
      // The window: the target's newest items, none of them this attempt's.
      live: [other],
      // Handed over in the store's order but not the time order a reader expects.
      records: [records[2], records[0], records[1]] as LiveItem[],
    });
    const ids = order(groups);
    expect(ids[0]).toBe("record:evt-1");
    expect(ids.indexOf("record:evt-2")).toBeGreaterThan(
      ids.indexOf("replay:1"),
    );
    expect(ids.indexOf("record:evt-2")).toBeLessThan(ids.indexOf("replay:3"));
    expect(ids.at(-1)).toBe("record:evt-3");
    expect(ids).not.toContain("record:evt-900");
  });

  /** Review 2's W01 (fix 2, L3): a record committed in the same millisecond as an item goes before it. */
  test("a record tied in time with an item is placed before it", () => {
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: false,
      agent: "worker",
      live: [],
      records: [
        record(9, "observation.recorded", "Observation recorded", 5_000),
      ],
    });
    const ids = order(groups);
    expect(ids.indexOf("record:evt-9")).toBeLessThan(ids.indexOf("replay:3"));
  });

  /** C1 review 3, L-c (bug-forge C2): two records in the same millisecond keep the store's order. */
  test("two records committed in the same millisecond are drawn in sequence order", () => {
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: false,
      agent: "worker",
      live: [],
      // Handed over newest sequence first, both at the same instant.
      records: [
        record(12, "observation.recorded", "Observation recorded", 2_500),
        record(11, "asset.recorded", "Asset recorded", 2_500),
      ],
    });
    const ids = order(groups).filter((id) => id.startsWith("record:"));
    expect(ids).toEqual(["record:evt-11", "record:evt-12"]);
  });

  test("a record both the server read and the live window hold is drawn once", () => {
    const groups = readOnlyGroups({
      replay: { view: replayed, floor: 10 },
      conversationId: ATTEMPT,
      routeOf: (item: LiveItem) => item.attemptId,
      working: true,
      agent: "worker",
      live: [records[1] as LiveItem, records[2] as LiveItem],
      records: [records[0] as LiveItem, records[1] as LiveItem],
    });
    const ids = order(groups).filter((id) => id.startsWith("record:"));
    expect(ids).toEqual(["record:evt-1", "record:evt-2", "record:evt-3"]);
  });
});
