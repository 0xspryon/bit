/**
 * The rules the planner chat makes its claims with.
 *
 * `chat.ts` lives in its own module so this file can exist — the division `scroll.test.ts`
 * records, with more riding on it. Every assertion here is about a sentence an operator
 * acts on: that an intent the planner added appears **once** and under its real id, that a
 * tool call which produced nothing stays visibly unresolved rather than looking committed,
 * and that the three ways a round can have no prose read as three different things.
 *
 * What is **not** here is the arrangement: the markup, the separators, the composer's
 * absence. Those are `chatComponent.test.ts`, which renders the component.
 */
import { describe, expect, test } from "bun:test";

import {
  bareToolName,
  bitMcpServerName,
  plannerStageServerName,
  claudeCodeToolName,
  type LiveItem,
  type LiveUsage,
  type PlanRoundView,
} from "@bit/contracts";

import {
  OPERATOR_TURN_KIND,
  retryNote,
  activityOrder,
  buildGoalConversation,
  contextMeter,
  contextMeterLabel,
  pastCompaction,
  domainSummary,
  goalUsageScope,
  groupDigits,
  kindLabel,
  isExitBetweenTurns,
  outcomeTint,
  roundUsageScope,
  rowsFor,
  turnModels,
  turnEndedAt,
  durationLabel,
  threadEntries,
  toolRunAttention,
  toolRunCount,
  usageScope,
  type ContextMeter,
  type SentTurn,
} from "../src/lib/chat";
import type { GoalConversationView } from "@bit/contracts";
import { replayItem } from "./fakeServer";

/** A group's rows that came from the server's replay (A6 F10): the same rows, `replay:` ids. */
const replayedRows = (
  group: { readonly rows: readonly { readonly key: string }[] } | undefined,
) => (group?.rows ?? []).filter((row) => row.key.startsWith("replay:"));

/** A group's rows from this tab's own feed: everything the replay did not bring. */
const liveRows = <Row extends { readonly key: string }>(
  group: { readonly rows: readonly Row[] } | undefined,
): Row[] => (group?.rows ?? []).filter((row) => !row.key.startsWith("replay:"));

const AT = 1_700_000_000_000;
const ROUND = "rnd_1";
const GOAL = "goal_1";

const round = (over: Partial<PlanRoundView> = {}): PlanRoundView => ({
  roundId: ROUND,
  goalId: GOAL,
  targetId: "acme-corp",
  status: "running",
  disposition: null,
  dispositionRationale: null,
  budget: 5,
  intentsAdded: 0,
  harnessSessionId: "ses_1",
  instanceId: "pi",
  providerId: "openai",
  modelId: "gpt-5.6-sol",
  startedAtSequence: 4,
  startedAt: AT,
  endedAt: null,
  number: 1,
  stages: [],
  closed: 0,
  nothingNew: null,
  nothingNewStreak: 0,
  nothingNewInFlight: false,
  notChecked: false,
  stopped: null,
  startedBy: "plan_next",
  startedFor: [],
  notMetAfter: null,
  steers: [],
  notes: [],
  ...over,
});

/** One activity item: narration, in this process's publish order. */
let published = 0;
const activity = (over: Partial<LiveItem> = {}): LiveItem => ({
  _tag: "item",
  id: `activity:${String(++published)}`,
  origin: "activity",
  sequence: null,
  kind: "turn.reply",
  at: AT,
  attemptId: null,
  roundId: ROUND,
  goalId: null,
  importId: null,
  headline: "Reply",
  body: "thinking",
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
  ...over,
});

/** One record item: committed, with the store's own sequence and id. */
let sequenced = 0;
const record = (over: Partial<LiveItem> = {}): LiveItem => {
  const next = ++sequenced;
  return {
    _tag: "item",
    id: `record:evt-${String(next)}`,
    origin: "record",
    sequence: next,
    kind: "intent.added",
    at: AT,
    attemptId: null,
    roundId: ROUND,
    goalId: null,
    importId: null,
    headline: "Intent",
    body: "intent int_real was added",
    tool: null,
    toolName: null,
    input: null,
    output: null,
    callId: null,
    outcome: null,
    ...over,
  };
};

/**
 * The MCP server name the round's tools really arrive under.
 *
 * Built by `@bit/contracts` rather than typed out, which is the whole point of this file's
 * change: the merge rule shipped broken because this suite hard-coded `tool: "create_exploration_intent"`
 * and the harness never sends that. A fixture built from the same module the reducer is
 * written against cannot drift from the reducer.
 */
const SERVER = plannerStageServerName("main");

/**
 * One call to one of *our* tools, named the way a driver names it.
 *
 * The wire form is `mcp__<server>__<tool>`, Claude Code's, read out of a live round's
 * DOM. **Neither the namespaced name
 * nor the reduced one is written by hand**: the first comes from the constructors and the
 * second from `bareToolName`, the very function `run/liveTranscript.ts` calls to produce
 * `LiveItem.toolName`.
 */
const call = (
  callId: string,
  bare = "create_exploration_intent",
  input = `{"question":"can the limiter be bypassed?"}`,
) => {
  const wire = claudeCodeToolName(SERVER, bare);
  return activity({
    kind: "tool.call",
    tool: wire,
    toolName: bareToolName(wire, SERVER) ?? null,
    callId,
    headline: wire,
    body: "",
    input,
  });
};

const result = (callId: string, failed: boolean) =>
  activity({
    kind: "tool.result",
    // A result is paired by `callId` alone — Claude Code's `tool_result` block carries no
    // tool name at all — so what is in these two fields is immaterial to the pairing. They
    // are still the real wire forms, so the fixture cannot be read as evidence for the
    // bare name working anywhere.
    tool: claudeCodeToolName(SERVER, "create_exploration_intent"),
    toolName: "create_exploration_intent",
    callId,
    headline: "create_exploration_intent",
    body: "",
    output: failed ? "duplicate: an open intent already asks this" : "int_real",
    outcome: failed ? "failed" : "ok",
  });

/** One round's rows, as the shared row rules build them (`rowsFor`). */
const chat = (input: {
  rounds?: readonly PlanRoundView[];
  items?: readonly LiveItem[];
}) => ({
  groups: [
    {
      rows: rowsFor(
        input.items ?? [],
        (input.rounds?.[0] ?? round()).status === "running",
      ),
    },
  ],
});
describe("labels", () => {
  test("a kind this build knows reads as words, and one it does not reads as itself", () => {
    expect(kindLabel("plan.round.settled")).toBe("Planner round settled");
    // `plan.round.steered` arrived with the goal conversation and is known now, which is
    // why the unknown example below is one no build writes: the claim is about the
    // fallback, and a kind that becomes known makes the test pass for the wrong reason.
    expect(kindLabel("plan.round.steered")).toBe("Steered");
    // The whole reason `LiveItem.kind` is a string on the wire: a tab one deploy behind
    // must render an item it has never seen rather than hiding it.
    expect(kindLabel("plan.round.invented")).toBe("plan.round.invented");
  });

  test("a process exit between turns is told apart from a turn's error (follow-ups B review, 3)", () => {
    const exit = (duringTurn?: boolean) =>
      replayItem(1, "turn.other", "the harness process ended", {
        headline: "error",
        outcome: duringTurn === false ? null : "failed",
        ...(duringTurn === undefined ? {} : { processExit: { duringTurn } }),
      });
    expect(isExitBetweenTurns(exit(false))).toBe(true);
    expect(isExitBetweenTurns(exit(true))).toBe(false);
    // A provider's error on a turn carries no processExit at all.
    expect(isExitBetweenTurns(exit())).toBe(false);
  });

  test("an outcome vocabulary that is not ours is left plain rather than guessed at", () => {
    expect(outcomeTint("failed")).toBe("danger");
    // A goal ending's chip, in the status's words (goal.ended's outcome).
    expect(outcomeTint("Completed · Met")).toBe("success");
    expect(outcomeTint("Completed · Not met")).toBe("plain");
    expect(outcomeTint("Ended by operator")).toBe("plain");
    expect(outcomeTint("uncertain")).toBe("warning");
    expect(outcomeTint("unheard-of")).toBe("plain");
    // A task still at work is a live running state: green (bug-forge 6).
    expect(outcomeTint("running")).toBe("running");
  });
});

describe("activityOrder", () => {
  test("it reads this process's publish order off an activity item", () => {
    expect(activityOrder(activity({ id: "activity:42" }))).toBe(42);
  });

  test("a record has none, because the counter is not its identity", () => {
    expect(activityOrder(record({ id: "record:evt-9" }))).toBeUndefined();
  });

  test("a refused action does not parse, because it is counted by another service", () => {
    // `activity:decision:<n>` was the policy service's answer order (gone with the gate,
    // 2026-11-06), not the narration bus's; an id shaped like it must still not parse.
    // Treating the two counters as one would compare numbers from different sequences.
    expect(
      activityOrder(activity({ id: "activity:decision:3" })),
    ).toBeUndefined();
  });
});

describe("the tool name the merge rule has to match", () => {
  /*
   * The regression these two guard, stated plainly: the rule shipped keyed on
   * `LiveItem.tool`, which for a planner's own tools is the driver's namespaced form. It
   * matched nothing against a real round — every write rendered twice, no write state was
   * ever computed, and `unresolved` was unreachable — and the suite could not catch it
   * because it fabricated the bare name in both fields. These cases build the name the way
   * the system does and assert the rule fires on it.
   */

  test("the fixtures carry the namespaced name the driver really sends", () => {
    const claude = call("call-1");
    // Not `create_exploration_intent`: the server's name is in the name.
    expect(claude.tool).toBe("mcp__bit-planner__create_exploration_intent");
    expect(claude.tool).not.toBe(claude.toolName);
    // And the reduced field is what the rule matches on, produced by the same function the
    // server calls.
    expect(claude.toolName).toBe("create_exploration_intent");
  });

  test("the rule fires on the driver's form, and `tool` alone would not match", () => {
    const view = chat({
      items: [call("call-1", "create_exploration_intent"), record({})],
    });
    const rows = view.groups[0]?.rows ?? [];
    expect(rows.length).toBe(1);
    expect(rows[0]?.write).toBe("recorded");
  });

  test("a harness's own tool is not namespaced and is not a write", () => {
    // `bareToolName` strips only the prefix this application chose, so a harness's `bash`
    // survives unchanged and does not accidentally become a tool of ours.
    const view = chat({
      items: [activity({ kind: "tool.call", tool: "bash", toolName: "bash" })],
    });
    expect(view.groups[0]?.rows[0]?.write).toBeNull();
  });
});

describe("a round stored before intent kinds still pairs its calls (F5 review 1, L6)", () => {
  // The planner's creation tool was `add_intent` until findings loop F5. A round stored
  // then replays its calls under that name: it must still merge with its record and say
  // its question, or an old round shows every intent twice.
  test("an add_intent call merges with its intent.added record, as each of today's three tools does", () => {
    for (const name of [
      "add_intent",
      "create_exploration_intent",
      "create_finding_intent",
      "create_fact_check_intent",
    ]) {
      const view = chat({
        items: [call("call-1", name), result("call-1", false), record({})],
      });
      const rows = view.groups[0]?.rows ?? [];
      expect({ name, rows: rows.length, write: rows[0]?.write }).toEqual({
        name,
        rows: 1,
        write: "recorded",
      });
    }
  });

  test("a pending add_intent call says the question it proposed", () => {
    const row = chat({ items: [call("call-1", "add_intent")] }).groups[0]
      ?.rows[0];
    expect(row?.write).toBe("pending");
    expect(row?.summary).toBe("can the limiter be bypassed?");
  });
});

describe("the one-line domain summary", () => {
  test("an create_exploration_intent call says the question it proposed", () => {
    // The brief's requirement. Without it the row is the raw MCP tool name over two empty
    // disclosure labels, and the question reaches the screen only once the record arrives —
    // which is exactly what a pending call cannot rely on.
    const view = chat({ items: [call("call-1")] });
    const row = view.groups[0]?.rows[0];
    expect(row?.write).toBe("pending");
    expect(row?.summary).toBe("can the limiter be bypassed?");
  });

  test("a record_round_disposition call says the disposition, in the panel's own words", () => {
    const view = chat({
      items: [
        call(
          "call-1",
          "record_round_disposition",
          `{"disposition":"objective_met","rationale":"the limiter is bypassable"}`,
        ),
      ],
    });
    // The same sentence the Planner tab prints for it, so one round does not read as two
    // different conclusions on one page.
    expect(view.groups[0]?.rows[0]?.summary).toBe(
      "Objective met — this ended the goal",
    );
  });

  test("a disposition outside the four is shown as the planner said it", () => {
    expect(
      domainSummary({
        toolName: "record_round_disposition",
        input: `{"disposition":"something_new"}`,
      }),
    ).toBe("something_new");
  });

  test("a summary is never guessed from arguments that will not parse", () => {
    // A large `create_exploration_intent` is capped at `NARRATION_FIELD_MAX` with a marker appended, so it
    // arrives as invalid JSON. The row then carries no summary and the arguments are still
    // there to open; inventing a sentence from a half-parsed payload is the one failure a
    // summary must not have.
    for (const input of [
      `{"question":"can the limi`,
      `{"question":""}`,
      `{"somethingElse":"x"}`,
      `"not an object"`,
    ]) {
      expect(
        domainSummary({ toolName: "create_exploration_intent", input }),
      ).toBeNull();
    }
    expect(domainSummary({ toolName: null, input: "{}" })).toBeNull();
    expect(
      domainSummary({ toolName: "create_exploration_intent", input: null }),
    ).toBeNull();
    // A read-only tool has no summary to give.
    expect(
      domainSummary({ toolName: "list_intents", input: `{"goalId":"g"}` }),
    ).toBeNull();
  });

  test("a recorded write keeps the record's own sentence and the call's summary beside it", () => {
    // `ChatItem` shows the summary only when the rendered item has no body, so a committed
    // record's own sentence is never doubled by a paraphrase of the request. Both are on the
    // row so the component can make that choice.
    const view = chat({
      items: [call("call-1"), record({ body: "intent int_real was added" })],
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.item.body).toBe("intent int_real was added");
    expect(row?.summary).toBe("can the limiter be bypassed?");
  });
});

describe("the pending-until-recorded merge rule", () => {
  test("an create_exploration_intent call renders once, and the record's id is what survives", () => {
    const asked = call("call-1");
    const committed = record({ id: "record:evt-real", body: "int_real added" });
    const view = chat({ items: [asked, result("call-1", false), committed] });

    const rows = view.groups[0]?.rows ?? [];
    // One row for the pair, not two. Showing both would report one intent as two.
    expect(rows.length).toBe(1);
    const row = rows[0];
    expect(row?.write).toBe("recorded");
    // The record wins: it is what is rendered and its id is the row's key.
    expect(row?.item.id).toBe("record:evt-real");
    expect(row?.key).toBe("record:evt-real");
    expect(row?.item.origin).toBe("record");
    // The call is kept, because it is the only place the arguments are.
    expect(row?.proposedBy?.id).toBe(asked.id);
    expect(row?.proposedBy?.input).toContain("limiter");
    // And the tool's own result is folded into the same row rather than left adrift.
    expect(row?.result?.outcome).toBe("ok");
  });

  test("a record that arrives before its narration still pairs", () => {
    // The record channel is ordered and the activity channel is not, so a narration entry
    // can land after the record it describes. Requiring the order would turn one late
    // entry into a row claiming an intent was never recorded.
    const committed = record({ id: "record:evt-first" });
    const view = chat({ items: [committed, call("call-1")] });
    const rows = view.groups[0]?.rows ?? [];
    expect(rows.length).toBe(1);
    expect(rows[0]?.write).toBe("recorded");
    expect(rows[0]?.item.id).toBe("record:evt-first");
  });

  test("two calls and two records pair in order, not by name", () => {
    // Nothing joins a `callId` to a store subject id, so the i-th write of a round belongs
    // with the i-th record it wrote. Both rows must be recorded and distinct.
    const view = chat({
      items: [
        call("call-1"),
        call("call-2"),
        record({ id: "record:evt-a" }),
        record({ id: "record:evt-b" }),
      ],
    });
    const rows = view.groups[0]?.rows ?? [];
    expect(rows.map((row) => row.write)).toEqual(["recorded", "recorded"]);
    expect(rows.map((row) => row.item.id)).toEqual([
      "record:evt-a",
      "record:evt-b",
    ]);
  });

  test("a write with no record yet is pending while the round runs", () => {
    const view = chat({ items: [call("call-1")] });
    expect(view.groups[0]?.rows[0]?.write).toBe("pending");
  });

  test("a tool call with no record stays visibly unresolved once the round has settled", () => {
    const view = chat({
      rounds: [round({ status: "settled", endedAt: AT + 1_000 })],
      items: [call("call-1")],
    });
    const row = view.groups[0]?.rows[0];
    // Not `recorded` and not silently dropped: either the record was lost from this tab's
    // feed or the write did not happen, and the chat is not allowed to pick.
    expect(row?.write).toBe("unresolved");
    expect(row?.item.kind).toBe("tool.call");
  });

  test("a call the harness says failed is refused, not unresolved", () => {
    const view = chat({
      rounds: [round({ status: "settled", endedAt: AT + 1_000 })],
      items: [call("call-1"), result("call-1", true)],
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.write).toBe("refused");
    // The store's instructive refusal is in the tool's own output, folded into the row.
    expect(row?.result?.output).toContain("duplicate");
  });

  test("a read-only tool is not a write at all", () => {
    const view = chat({ items: [call("call-1", "list_intents")] });
    const row = view.groups[0]?.rows[0];
    expect(row?.write).toBeNull();
    expect(row?.item.kind).toBe("tool.call");
  });

  test("a result naming no call is a row of its own rather than guessed into one", () => {
    // Falling back to the tool name would attribute one call's output to a different call.
    const view = chat({
      items: [
        call("call-1"),
        activity({
          kind: "tool.result",
          tool: "create_exploration_intent",
          callId: null,
          outcome: "ok",
          output: "whose?",
        }),
      ],
    });
    const rows = view.groups[0]?.rows ?? [];
    expect(rows.length).toBe(2);
    expect(rows[1]?.item.kind).toBe("tool.result");
  });
});

/* ── The goal conversation ───────────────────────────────────────────────────── */

/**
 * The goal agent's worker writes pair with their own record by operation id, never by
 * order (bug-forge C2 fix 1, M1).
 *
 * A review found a second critical `message_worker` row claiming "with your approval": bit
 * writes an `intent.chain` delivery record for every critical message the operator
 * approves, which no call made, and the order pass handed the next call that record. These
 * are the brief's cases: two and three critical requests in a turn, an approval and a
 * decline between them, and a message sent at once among them.
 */
describe("the goal agent's worker writes pair by operation id (M1)", () => {
  const GOAL_SERVER = bitMcpServerName(GOAL);
  const worker = (
    callId: string,
    operationId: string,
    critical: boolean,
    bare = "message_worker",
  ) => {
    const wire = claudeCodeToolName(GOAL_SERVER, bare);
    return activity({
      kind: "tool.call",
      roundId: null,
      goalId: GOAL,
      tool: wire,
      toolName: bareToolName(wire, GOAL_SERVER) ?? null,
      callId,
      headline: wire,
      body: "",
      input:
        bare === "message_worker"
          ? JSON.stringify({
              operation_id: operationId,
              attempt_id: "att_1",
              message: `message ${operationId}`,
              why: `why ${operationId}`,
              critical,
            })
          : JSON.stringify({
              operation_id: operationId,
              attempt_id: "att_1",
              reason: `reason ${operationId}`,
            }),
    });
  };
  const answered = (callId: string, output: string) =>
    activity({
      kind: "tool.result",
      roundId: null,
      goalId: GOAL,
      toolName: "message_worker",
      callId,
      headline: "message_worker",
      body: "",
      output,
      outcome: "ok",
    });
  /** A record of the intent's history, under the goal agent's scope. */
  const chainRecord = (body: string, writeId?: string) =>
    record({
      kind: "intent.chain",
      roundId: null,
      goalId: GOAL,
      headline: "Is the coupon bound to one cart?",
      body,
      ...(writeId === undefined ? {} : { writeId }),
    });
  const asked = (op: string) =>
    chainRecord(
      `Asked you to approve a critical message to Worker 1: why ${op}`,
      op,
    );
  /** bit's delivery after Approve once: same operation id on the event, no writeId. */
  const deliveredOnApproval = () =>
    chainRecord("Messaged Worker 1 from the goal chat, with your approval.");
  const sentAtOnce = (op: string) =>
    chainRecord("Messaged Worker 1 from the goal chat.", op);

  /** Each row as `<call id or -> → <body>`: what an operator reads, in order. */
  const read = (items: readonly LiveItem[]): string[] =>
    rowsFor(items, true).map(
      (row) =>
        `${row.proposedBy?.callId ?? row.item.callId ?? "-"} → ${row.item.body}`,
    );

  test("two critical requests with Approve once between them: the second asks, it does not claim the approval", () => {
    const rows = read([
      worker("c1", "op_a", true),
      answered("c1", `{"status":"awaiting_operator"}`),
      asked("op_a"),
      deliveredOnApproval(),
      worker("c2", "op_b", true),
      answered("c2", `{"status":"awaiting_operator"}`),
      asked("op_b"),
    ]);
    expect(rows).toEqual([
      "c1 → Asked you to approve a critical message to Worker 1: why op_a",
      "- → Messaged Worker 1 from the goal chat, with your approval.",
      "c2 → Asked you to approve a critical message to Worker 1: why op_b",
    ]);
  });

  test("before its own record arrives, the second call waits rather than taking the approval's delivery", () => {
    const rows = rowsFor(
      [
        worker("c1", "op_a", true),
        asked("op_a"),
        deliveredOnApproval(),
        worker("c2", "op_b", true),
      ],
      true,
    );
    const second = rows.find((row) => row.item.callId === "c2");
    expect(second?.item.kind).toBe("tool.call");
    expect(second?.write).toBe("pending");
    expect(
      rows.filter((row) => row.item.body.includes("with your approval")),
    ).toHaveLength(1);
  });

  test("three critical requests, an approval and a decline between them, and a message sent at once among them", () => {
    const rows = read([
      worker("c1", "op_a", true),
      asked("op_a"),
      deliveredOnApproval(),
      worker("c2", "op_b", true),
      asked("op_b"),
      // Declined: bit's settling is the operator's, under their scope, and not in this
      // chat; nothing is delivered.
      worker("c3", "op_c", false),
      sentAtOnce("op_c"),
      worker("c4", "op_d", true, "request_worker_stop"),
      chainRecord("Asked you to stop Worker 1: reason op_d", "op_d"),
    ]);
    expect(rows).toEqual([
      "c1 → Asked you to approve a critical message to Worker 1: why op_a",
      "- → Messaged Worker 1 from the goal chat, with your approval.",
      "c2 → Asked you to approve a critical message to Worker 1: why op_b",
      "c3 → Messaged Worker 1 from the goal chat.",
      "c4 → Asked you to stop Worker 1: reason op_d",
    ]);
  });

  test("records that arrive before their calls (a replay's record feed) still pair by id", () => {
    const rows = read([
      asked("op_a"),
      deliveredOnApproval(),
      asked("op_b"),
      worker("c1", "op_a", true),
      worker("c2", "op_b", true),
    ]);
    expect(rows).toEqual([
      "- → Messaged Worker 1 from the goal chat, with your approval.",
      "c1 → Asked you to approve a critical message to Worker 1: why op_a",
      "c2 → Asked you to approve a critical message to Worker 1: why op_b",
    ]);
  });

  test("a call whose record is not on the page takes no other record of the kind", () => {
    const rows = rowsFor(
      [
        worker("c1", "op_gone", true),
        deliveredOnApproval(),
        sentAtOnce("op_other"),
      ],
      true,
    );
    expect(rows.find((row) => row.item.callId === "c1")?.item.kind).toBe(
      "tool.call",
    );
    expect(rows.filter((row) => row.item.origin === "record")).toHaveLength(2);
  });
});

describe("the goal conversation", () => {
  const conversation = (
    over: Partial<GoalConversationView> = {},
  ): GoalConversationView => ({
    targetId: "acme-corp",
    goalId: GOAL,
    goalSessionId: GOAL,
    harnessSessionId: "ses_goal",
    live: true,
    source: "harness",
    ephemeral: true,
    note: "From Pi, which may delete it.",
    items: [],
    truncated: false,
    omittedBlank: 0,
    at: AT,
    ...over,
  });

  const sent = (over: Partial<SentTurn> = {}): SentTurn => ({
    index: 1,
    text: "look at the lockout path",
    at: AT,
    after: 0,
    ...over,
  });

  const built = (input: {
    items?: readonly LiveItem[];
    conversation?: GoalConversationView | undefined;
    sent?: readonly SentTurn[];
    narrationFloor?: number | undefined;
    /**
     * How many turns had been sent when the replay was asked for.
     *
     * Defaults to **every** turn the case passes, which is the "the replay was asked for
     * after everything on screen" arrangement most of these cases want. The one case that
     * matters most passes `0` explicitly, because that is the real state of a replay read
     * on open: it cannot contain a message sent afterwards.
     */
    replayedThrough?: number;
    awaiting?: boolean;
    /**
     * Whether anything more can arrive, which is the goal's own status.
     *
     * Defaults to `true` — an active goal — because that is the state nearly every case
     * here is about. The one block that varies it is the write states: `pending` and
     * `unresolved` are the same row under the two answers, and the hardcoded `true` this
     * replaced made the second unreachable.
     */
    conversationLive?: boolean;
  }) =>
    buildGoalConversation({
      goalId: GOAL,
      items: input.items ?? [],
      conversation: input.conversation,
      narrationFloor: input.narrationFloor,
      sent: input.sent ?? [],
      replayedThrough: input.replayedThrough ?? (input.sent ?? []).length,
      awaiting: input.awaiting ?? false,
      conversationLive: input.conversationLive ?? true,
    });

  test("a take is not a row: no empty 'Message taken' in the goal panel (A6 U4 review)", () => {
    const view = built({
      items: [
        activity({ roundId: null, goalId: GOAL, body: "on it" }),
        activity({
          roundId: null,
          goalId: GOAL,
          kind: "turn.taken",
          headline: "Taken",
          body: "",
          messageIds: ["aaaaaaaabbbbbbbbccccccccdddddddd"],
        }),
      ],
    });
    expect(
      view.groups.flatMap((group) => group.rows.map((row) => row.item.kind)),
    ).toEqual(["turn.reply"]);
  });

  test("a goal nobody has talked to has no group at all, not an empty one", () => {
    // The fifth source, and the shape it is rendered in: `Chat` prints its `empty`
    // sentence when there are no groups, which is the right rendering of "there is no
    // conversation" — as against the three ways a conversation that exists can have no
    // prose, which are shown inside a group.
    const view = built({ conversation: conversation({ source: "absent" }) });
    expect(view.groups).toEqual([]);
  });

  test("a conversation this process no longer holds is shown and marked as such", () => {
    const view = built({
      conversation: conversation({
        live: false,
        items: [replayItem(0, "turn.reply", "two rounds have run")],
        note: "From Claude Code. This conversation was opened by a server process that is no longer running.",
      }),
    });

    const group = view.groups[0];
    expect(group?.prose._tag).toBe("replayed");
    expect(replayedRows(group)).toHaveLength(1);
    // The separator reads this: the words are here and the conversation is not continuable,
    // which are two facts and must not be collapsed into one.
    expect(group?.subject.conversation?.live).toBe(false);
  });

  test("only this goal's items are in it", () => {
    const view = built({
      items: [
        activity({ goalId: GOAL, roundId: null, body: "the agent" }),
        activity({ goalId: "goal_other", roundId: null, body: "another goal" }),
        activity({ goalId: null, roundId: ROUND, body: "a planner round" }),
      ],
      conversation: conversation(),
    });

    expect(liveRows(view.groups[0]).map((row) => row.item.body)).toEqual([
      "the agent",
    ]);
  });

  test("an operator's own message is a row, marked activity and never a record", () => {
    const view = built({ sent: [sent()], conversation: conversation() });

    const row = view.groups[0]?.rows[0];
    expect(row?.item.kind).toBe(OPERATOR_TURN_KIND);
    expect(row?.item.body).toBe("look at the lockout path");
    // Not part of the record, not stored, gone on a reload — and the row says so rather
    // than borrowing the authority of a committed event.
    expect(row?.item.origin).toBe("activity");
    expect(row?.item.sequence).toBeNull();
    // And it cannot be read as a narration entry by the floor, which would drop it.
    expect(activityOrder(row?.item as LiveItem)).toBeUndefined();
  });

  test("a sent message the replay has brought back is shown once", () => {
    /*
     * Important finding 6's second half, seen in the browser: the operator's first sentence
     * appeared twice — once in the replayed block, because the harness stores it and the
     * server now trims its framing off, and once as this tab's own "YOU" row.
     *
     * The match is on the operator's own verbatim words, which is a much stronger key than
     * anything the narration join could use, and it cancels **one** local turn per replayed
     * entry rather than filtering by text.
     */
    const view = built({
      conversation: conversation({
        items: [
          replayItem(0, "turn.operator", "look at the lockout path"),
          replayItem(1, "turn.reply", "I will steer the planner."),
        ],
      }),
      sent: [sent()],
    });

    expect(replayedRows(view.groups[0])).toHaveLength(2);
    // No "YOU" row for a sentence the replayed block above already shows.
    expect(liveRows(view.groups[0])).toEqual([]);
  });

  test("a sentence re-sent after a stale replay is still shown", () => {
    /*
     * The false positive the one-for-one drop had, and the reason the bound exists.
     *
     * The replay is read on open and re-read only after a send that *opens* a conversation,
     * so by the time an operator types into a live conversation it is stale. Cancelling by
     * text alone meant a re-sent short sentence — "ok", "continue", "yes" — was matched
     * against the old entry and rendered **nowhere**: a review measured zero operator rows
     * for exactly this input. The message was still delivered, which is what makes it the
     * worse failure: the operator cannot tell.
     *
     * `replayedThrough: 0` is the honest state of that replay. The new turn is numbered 1,
     * so no answer read before it was sent can contain it, and it is never a candidate.
     */
    const view = built({
      conversation: conversation({
        items: [
          replayItem(0, "turn.operator", "ok"),
          replayItem(1, "turn.reply", "done"),
        ],
      }),
      sent: [sent({ index: 1, text: "ok" })],
      replayedThrough: 0,
    });

    expect(liveRows(view.groups[0]).map((row) => row.item.body)).toEqual([
      "ok",
    ]);
    // And the old entry is still in the replayed block above it, which is correct: those
    // are two different messages that happen to say the same thing.
    expect(replayedRows(view.groups[0])).toHaveLength(2);
  });

  test("the same sentence sent twice with one in the replay still shows two", () => {
    // Counted, not filtered: an operator who sends "ok" twice has sent two messages, and a
    // replay that has caught up with one of them must not hide the other.
    const view = built({
      conversation: conversation({
        items: [replayItem(0, "turn.operator", "ok")],
      }),
      sent: [
        sent({ index: 1, text: "ok" }),
        sent({ index: 2, text: "ok", after: 1 }),
      ],
    });

    expect(liveRows(view.groups[0]).map((row) => row.item.body)).toEqual([
      "ok",
    ]);
  });

  test("a sent message the replay does not have is kept", () => {
    // The ordinary state of a second or later message: nothing is dropped on the strength
    // of a replay that does not contain it.
    const view = built({
      conversation: conversation({
        items: [replayItem(0, "turn.reply", "One round has run.")],
      }),
      sent: [sent({ text: "and the admin console?" })],
    });

    expect(liveRows(view.groups[0]).map((row) => row.item.body)).toEqual([
      "and the admin console?",
    ]);
  });

  test("a sent message sorts before the narration that answered it", () => {
    /*
     * The join, and it is the same one the replay uses rather than a second mechanism: the
     * turn carries the activity publish order it was sent at, so it lands before the first
     * entry that arrived after it. Comparing timestamps instead would compare this tab's
     * clock with the server's, and the order would wobble for no visible reason.
     */
    const before = activity({ goalId: GOAL, roundId: null, body: "earlier" });
    const after = activity({ goalId: GOAL, roundId: null, body: "later" });
    const order = activityOrder(before);
    expect(order).toBeDefined();

    const view = built({
      items: [before, after],
      sent: [sent({ after: order ?? 0 })],
      conversation: conversation(),
    });

    expect(liveRows(view.groups[0]).map((row) => row.item.body)).toEqual([
      "earlier",
      "look at the lockout path",
      "later",
    ]);
  });

  test("the three empty states read as three different things", () => {
    const states: {
      source: GoalConversationView["source"];
      expected: ReturnType<typeof built>["groups"][number]["prose"]["_tag"];
    }[] = [
      { source: "pending", expected: "pending" },
      { source: "forgotten", expected: "forgotten" },
      { source: "none", expected: "none" },
    ];
    for (const state of states) {
      const view = built({
        conversation: conversation({
          source: state.source,
          note: `the note for ${state.source}`,
        }),
        // A sent message so there is something to render a group for at all; the prose is
        // the claim under test.
        sent: [sent()],
      });
      expect(view.groups[0]?.prose._tag).toBe(state.expected);
    }
  });

  test("a conversation the replay has not answered for yet reads as loading", () => {
    const view = built({ sent: [sent()], conversation: undefined });
    expect(view.groups[0]?.prose._tag).toBe("loading");
  });

  /**
   * The goal agent's own writes, and the merge rule over them.
   *
   * **This block exists because nothing in the web suite named a goal-agent tool.** The
   * merge rule was fixed for the planner's two tools and left broken for the goal agent's,
   * so a steer and a goal ending rendered twice on this surface for two slices — and a
   * whole-branch review had to measure it by driving this function with fixtures, because no
   * test could fail. The lesson slice 8 learned for the planner applies here identically:
   * the wire name is built by `@bit/contracts` from the goal's own MCP server name, never
   * typed out, so a fixture cannot assert against a tool-name space the system does not
   * produce.
   */
  describe("the goal agent's write tools", () => {
    /** The MCP server the goal agent's tools really arrive under: `bit-<goalId>`. */
    const GOAL_SERVER = bitMcpServerName(GOAL);

    /** One call to a goal-agent tool, named the way a driver names it. */
    const goalCall = (
      bare: string,
      callId: string,
      input: string | null = null,
    ): LiveItem => {
      const wire = claudeCodeToolName(GOAL_SERVER, bare);
      return activity({
        kind: "tool.call",
        // The goal agent's narration is published under the goal subject, so a goal id and
        // no round id is what reaches this surface.
        goalId: GOAL,
        roundId: null,
        tool: wire,
        toolName: bareToolName(wire, GOAL_SERVER) ?? null,
        callId,
        headline: wire,
        body: "",
        input,
      });
    };

    /** One record the agent's own write produced, carried by its caller scope's goal. */
    const goalRecord = (kind: string, body: string): LiveItem =>
      record({ kind, goalId: GOAL, roundId: null, body });

    test("a steer renders once, as the record, with the call folded into it", () => {
      /*
       * Measured as **2** rows before the fix, which is slice 8's I1 surviving on the
       * surface it was never applied to. `live.ts` declares the pairing on
       * `plan.round.steered` in so many words — "it is the record half of the
       * `steer_planner` tool call the agent made" — and the table in `chat.ts` did not
       * implement it.
       */
      const view = built({
        items: [
          goalCall("steer_planner", "toolu_steer"),
          goalRecord("plan.round.steered", "a steer landed on round rnd_1"),
        ],
        conversation: conversation(),
      });

      const rows = liveRows(view.groups[0]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.item.kind).toBe("plan.round.steered");
      expect(rows[0]?.item.origin).toBe("record");
      // The call is kept rather than discarded: it is the only place the directive the
      // agent passed is, since the record deliberately carries no directive text.
      expect(rows[0]?.proposedBy?.toolName).toBe("steer_planner");
      expect(rows[0]?.write).toBe("recorded");
    });

    test("a queued steer folds into its queued record; steered and not delivered are records of their own (fix 2)", () => {
      /*
       * A steer queued while the challengers run writes `plan.round.steer.queued`, not
       * `plan.round.steered`: the call pairs with that, by the `how` its result names. The
       * later `plan.round.steered` (delivered) or `plan.round.steer.not_delivered` has no
       * call behind it and stands as its own row.
       */
      const queuedResult = activity({
        kind: "tool.result",
        goalId: GOAL,
        roundId: null,
        callId: "toolu_steer",
        output: JSON.stringify({
          round_id: "rnd_1",
          round_number: 2,
          how: "queued",
          steer_state: "queued",
          delivered: true,
          recorded: true,
        }),
        outcome: "ok",
      });
      const view = built({
        items: [
          goalCall("steer_planner", "toolu_steer"),
          queuedResult,
          goalRecord(
            "plan.round.steer.queued",
            "The goal agent's steer is queued for the main agent of round 2.",
          ),
          goalRecord(
            "plan.round.steer.not_delivered",
            "The goal agent's steer for round 2 was not delivered: the round was stopped before its main agent ran.",
          ),
        ],
        conversation: conversation(),
      });
      const rows = liveRows(view.groups[0]);
      expect(
        rows.map((row) => `${row.item.kind}:${String(row.write)}`),
      ).toEqual([
        "plan.round.steer.queued:recorded",
        "plan.round.steer.not_delivered:null",
      ]);
      expect(rows[0]?.proposedBy?.toolName).toBe("steer_planner");
      expect(kindLabel("plan.round.steer.not_delivered")).toBe(
        "Steer not delivered",
      );
    });

    test("a goal ending renders once, under the same rule", () => {
      const view = built({
        items: [
          goalCall("end_goal", "toolu_end"),
          goalRecord("goal.ended", "this goal was ended: met"),
        ],
        conversation: conversation(),
      });

      const rows = liveRows(view.groups[0]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.item.kind).toBe("goal.ended");
      expect(rows[0]?.write).toBe("recorded");
    });

    test("a wake is not a write here, because its record never reaches this chat", () => {
      /*
       * The decision, asserted rather than left to fall out of an absent table entry.
       *
       * `wake_planner` writes `plan.round.started`, and that event is appended with
       * `callerScope: null` — so it carries no goal id and does not pass this surface's
       * filter. Listing it would make every wake read `pending` forever, which is a chat
       * claiming a write may have been lost when it is simply recorded under the round.
       */
      const view = built({
        items: [goalCall("wake_planner", "toolu_wake")],
        conversation: conversation(),
      });

      const rows = liveRows(view.groups[0]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.item.toolName).toBe("wake_planner");
      // `null`, which is "not a write on this surface" — not `unresolved`, which would be a
      // claim that a record went missing.
      expect(rows[0]?.write).toBeNull();
    });

    test("a steer the record has not answered is pending, and unresolved once the goal ends", () => {
      /*
       * The two states the hardcoded `true` collapsed into one.
       *
       * Decision 12's second branch opens a round carrying the directive and writes no
       * steer event at all, so an unpaired `steer_planner` is the ordinary case rather than
       * an anomaly. While the goal is active a record may still arrive, so `pending` is
       * right; once the goal is ended nothing more can, and a row that still said `pending`
       * would be waiting on a write that will never resolve.
       */
      const items = [goalCall("steer_planner", "toolu_steer")];
      expect(
        built({ items, conversation: conversation() }).groups[0]?.rows[0]
          ?.write,
      ).toBe("pending");
      expect(
        built({ items, conversation: conversation(), conversationLive: false })
          .groups[0]?.rows[0]?.write,
      ).toBe("unresolved");
    });

    test("a refused write is refused, not left open", () => {
      // The harness said the call failed, so the write did not happen and that is a
      // resolved answer rather than an open question.
      const view = built({
        items: [
          goalCall("end_goal", "toolu_end"),
          activity({
            kind: "tool.result",
            goalId: GOAL,
            roundId: null,
            callId: "toolu_end",
            output: "goal_ended: this goal has already ended",
            outcome: "failed",
          }),
        ],
        conversation: conversation(),
      });

      const rows = liveRows(view.groups[0]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.write).toBe("refused");
    });

    test("a read the agent made is not a write at all", () => {
      // The control for the block: eight tools reach this surface and three of them are
      // writes. A read collapses nothing and carries no write state.
      const view = built({
        items: [goalCall("get_goal_briefing", "toolu_read")],
        conversation: conversation(),
      });
      expect(view.groups[0]?.rows[0]?.write).toBeNull();
    });
  });
});

/* ── The context meter ───────────────────────────────────────────────────────── */

/**
 * What the figure at the top of a pane is allowed to say.
 *
 * Three claims, and every one of them was a way to be wrong:
 *
 * 1. **The numerator is one model call.** Both drivers publish running totals that re-count
 *    the cached prefix per call, so a meter built from those reads four to five times high
 *    (DECISIONS.md §24.4: 90 784 against 23 179 on Claude Code). The fixture below carries both figures so a regression to the easy one
 *    fails here.
 * 2. **No limit, no percentage.** Ruling 3. An honest "14,870 tokens" beats a fabricated
 *    "7%".
 * 3. **One call per session, latest wins.** A repeat of a call's id replaces it; nothing
 *    anywhere adds two of these together.
 */
describe("the context meter", () => {
  const usage = (over: Partial<LiveUsage> = {}): LiveUsage => ({
    _tag: "usage",
    callId: "msg_1",
    promptTokens: 13_750,
    outputTokens: 3,
    contextLimit: 200_000,
    compactionAt: 170_000,
    model: null,
    attemptId: null,
    roundId: ROUND,
    goalId: null,
    importId: null,
    at: AT,
    ...over,
  });

  /** The meter for a frame, with the "no call yet" case ruled out loudly. */
  const meterOf = (frame: LiveUsage): ContextMeter => {
    const meter = contextMeter(frame);
    if (meter === undefined) throw new Error("expected a meter for this frame");
    return meter;
  };

  /** The one-line figure for a frame. */
  const labelOf = (frame: LiveUsage): string =>
    contextMeterLabel(meterOf(frame));

  test("the figure is the last call's own context, not the session's spend", () => {
    /*
     * The probe's fifth and last call: 150 uncached, 13 600 read from the cache, 3 output.
     * Its context is 13 753. The **session total** at that same moment was 14 504 input,
     * 113 output, 85 reasoning and 51 136 cache read — 65 838 together, 4.8 times as much
     * — and that total is what `session.usage.updated` and `session.tokens` carry.
     *
     * Both numbers are in this test on purpose. A meter that regressed to the cumulative
     * field would still produce a plausible-looking percentage, so the assertion names the
     * wrong answer as well as the right one.
     */
    const meter = contextMeter(usage());
    expect(meter?.tokens).toBe(13_753);
    expect(meter?.tokens).not.toBe(65_838);
    expect(meter?.percent).toBe(7);
    expect(meter?.limit).toBe(200_000);
    expect(meter?.outputStated).toBe(true);
    expect(labelOf(usage())).toBe("13,753 / 200,000 · 7%");
  });

  test("no limit means no percentage, and the tokens still read", () => {
    const unlimited = usage({
      promptTokens: 14_870,
      outputTokens: null,
      contextLimit: null,
    });
    const meter = contextMeter(unlimited);
    expect(meter?.limit).toBeNull();
    expect(meter?.percent).toBeNull();
    expect(labelOf(unlimited)).toBe("14,870 tokens");
  });

  test("an unstated output count is not a zero, and the meter says which", () => {
    // Claude Code's `assistant` frames carry a stale output count, so the server omits it.
    // The figure is then the prompt side alone and runs short — stated rather than rounded
    // away.
    const meter = contextMeter(
      usage({
        promptTokens: 21_388,
        outputTokens: null,
        contextLimit: 1_000_000,
      }),
    );
    expect(meter?.tokens).toBe(21_388);
    expect(meter?.outputStated).toBe(false);
    expect(meter?.outputTokens).toBeNull();
  });

  test("a real fraction that rounds to nothing says so rather than reading as zero", () => {
    const sliver = usage({
      promptTokens: 1_500,
      outputTokens: 0,
      contextLimit: 1_000_000,
    });
    expect(contextMeter(sliver)?.percent).toBe(0);
    expect(labelOf(sliver)).toBe("1,500 / 1,000,000 · <1%");
  });

  test("the harness's own compaction point is carried, as a fraction of the window", () => {
    /*
     * The number the meter would otherwise imply does not exist.
     *
     * a model whose harness rewrites the session at 231 200 tokens, 58 % of the 400 000
     * the bar is drawn against. So a bar with no mark on it tells an
     * operator that nothing happens until it reads full, and the thing they would actually
     * act on arrives a little past halfway.
     */
    const meter = meterOf(
      usage({
        promptTokens: 120_000,
        outputTokens: 500,
        contextLimit: 400_000,
        compactionAt: 231_200,
      }),
    );
    expect(meter.compactionAt).toBe(231_200);
    expect(meter.compactionPercent).toBe(58);
    // Below it, so nothing has been rewritten yet.
    expect(pastCompaction(meter)).toBe(false);
  });

  test("past the compaction point is its own state, because the next figure gets smaller", () => {
    const meter = meterOf(
      usage({
        promptTokens: 235_000,
        outputTokens: 0,
        contextLimit: 400_000,
        compactionAt: 231_200,
      }),
    );
    // Not "nearly full" — 59 % of the window — but past the point where the harness is
    // about to replace the conversation with a summary, or has just done so. The figure
    // itself still measures a call that really was sent at this size.
    expect(meter.percent).toBe(59);
    expect(pastCompaction(meter)).toBe(true);
  });

  test("no window means no fraction to mark, even when a threshold is known", () => {
    const meter = contextMeter(
      usage({ contextLimit: null, compactionAt: 170_000 }),
    );
    expect(meter?.compactionAt).toBe(170_000);
    // A mark is a mark *on* something. The panel still states the number in words.
    expect(meter?.compactionPercent).toBeNull();
  });

  test("a harness that states no threshold gets no mark and no sentence", () => {
    const meter = meterOf(usage({ compactionAt: null }));
    expect(meter.compactionAt).toBeNull();
    expect(meter.compactionPercent).toBeNull();
    // And "we have not been told" is never read as "it will never compact": `pastCompaction`
    // is false, which is what stops a warning being drawn for an unmeasured policy.
    expect(pastCompaction(meter)).toBe(false);
  });

  test("a session that has not called a model yet has no meter", () => {
    expect(contextMeter(undefined)).toBeUndefined();
  });

  test("a nonsense window costs the percentage rather than producing an Infinity", () => {
    const meter = contextMeter(usage({ contextLimit: 0 }));
    expect(meter?.limit).toBeNull();
    expect(meter?.percent).toBeNull();
  });

  test("a frame is scoped to the one agent it measures, and an unattributed one is dropped", () => {
    // A page shows a planner round above a goal conversation: two agents, two sessions,
    // two windows. A figure shown against the wrong one is worse than no figure.
    expect(usageScope(usage())).toBe(roundUsageScope(ROUND));
    expect(usageScope(usage({ roundId: null, goalId: GOAL }))).toBe(
      goalUsageScope(GOAL),
    );
    expect(usageScope(usage({ roundId: null, attemptId: "att_1" }))).toBe(
      "attempt:att_1",
    );
    expect(usageScope(usage({ roundId: null }))).toBeUndefined();
  });

  test("the figure is grouped the same way in a test as on a screen", () => {
    // `toLocaleString` would answer differently under the runner's locale than in a
    // browser, which is a test passing for the wrong reason.
    expect(groupDigits(13_753)).toBe("13,753");
    expect(groupDigits(0)).toBe("0");
    expect(groupDigits(999)).toBe("999");
    expect(groupDigits(1_000_000)).toBe("1,000,000");
  });
});

/* ── One renderer for live and replay (A6 F10) ──────────────────────────────── */

/* ── A6 U4: a thread's turn, as D3 and D4 draw it ─────────────────────────── */

describe("U4: consecutive tool calls fold into one line", () => {
  test("each run of tool rows is one entry; prose between runs splits them", () => {
    const rows = rowsFor(
      [
        activity({ body: "fetching" }),
        call("c1", "fetch_page"),
        result("c1", false),
        call("c2", "create_exploration_intent"),
        call("c3", "create_exploration_intent"),
        activity({ body: "written" }),
        call("c4", "fetch_page"),
      ],
      false,
    );
    const entries = threadEntries(rows);
    expect(
      entries.map((entry) =>
        entry._tag === "row"
          ? `row:${entry.row.item.body}`
          : `${toolRunCount(entry.summary.count)} · ${entry.summary.names.join(", ")}`,
      ),
    ).toEqual([
      "row:fetching",
      "Ran 3 commands · fetch_page, create_exploration_intent",
      "row:written",
      "Ran 1 command · fetch_page",
    ]);
    // A run is keyed by its first row, so it keeps its place as it grows.
    expect(entries[1]?.key).toBe(`tools:${rows[1]?.key ?? ""}`);
  });

  test("the folded line names what needs the operator and leaves the expected unsaid", () => {
    const [run] = threadEntries(
      rowsFor(
        [
          call("c1", "create_exploration_intent"),
          result("c1", true),
          call("c2", "create_exploration_intent"),
          call("c3", "fetch_page"),
          { ...result("c3", true), toolName: "fetch_page" },
        ],
        false,
      ),
    );
    if (run?._tag !== "tools") throw new Error("not a run");
    // One refused write, one write with neither record nor failure, one failed read.
    expect(toolRunAttention(run.summary)).toEqual([
      "1 refused",
      "1 unresolved",
      "1 failed",
    ]);
    const [quiet] = threadEntries(
      rowsFor([call("c9", "fetch_page"), result("c9", false)], false),
    );
    if (quiet?._tag !== "tools") throw new Error("not a run");
    expect(toolRunAttention(quiet.summary)).toEqual([]);
    expect(quiet.summary.pending).toBe(false);
    const [inFlight] = threadEntries(
      rowsFor([call("c8", "create_exploration_intent")], true),
    );
    if (inFlight?._tag !== "tools") throw new Error("not a run");
    expect(inFlight.summary.pending).toBe(true);
  });

  test("a write its tool answered is not unresolved for want of a record: a stage's replay carries none", () => {
    const rows = rowsFor(
      [
        call("c1", "create_exploration_intent"),
        result("c1", false),
        call("c2", "record_round_disposition"),
        result("c2", false),
        call("c3", "pause_goal"),
        result("c3", false),
        // No answer at all, and one that says neither ok nor failed: still open questions.
        call("c4", "create_exploration_intent"),
        call("c5", "create_exploration_intent"),
        { ...result("c5", false), outcome: null },
      ],
      false,
    );
    expect(rows.map((row) => row.write)).toEqual([
      null,
      null,
      null,
      "unresolved",
      "unresolved",
    ]);
    const [run] = threadEntries(rows);
    if (run?._tag !== "tools") throw new Error("not a run");
    expect(toolRunAttention(run.summary)).toEqual(["2 unresolved"]);
  });

  test("a run of question calls says how many were asked, on every harness's tool (Pi's too)", () => {
    for (const tool of ["AskUserQuestion", "ask_user_question"]) {
      const [run] = threadEntries(
        rowsFor(
          [
            // A harness's own tool, not an MCP one: no server namespace, no bare name.
            activity({
              kind: "tool.call",
              tool,
              toolName: null,
              callId: "q1",
              headline: tool,
              body: "",
              input: JSON.stringify({
                questions: [{ question: "A?" }, { question: "B?" }],
              }),
            }),
          ],
          true,
        ),
      );
      if (run?._tag !== "tools") throw new Error("not a run");
      expect(run.summary.asked).toEqual({ questions: 2, waiting: true });
    }
    const [other] = threadEntries(
      rowsFor([call("q2", "ask_user_question")], true),
    );
    if (other?._tag !== "tools") throw new Error("not a run");
    expect(other.summary.asked).toBeUndefined();
  });

  test("a record no call claims, a sub-agent and a harness note are not tool calls", () => {
    const entries = threadEntries(
      rowsFor(
        [
          record({ body: "intent int_x was added" }),
          activity({
            kind: "subagent",
            headline: "explore",
            callId: "a1",
            outcome: "running",
          }),
          activity({
            kind: "turn.other",
            headline: "interrupted",
            body: "stopped",
          }),
        ],
        false,
      ),
    );
    expect(entries.map((entry) => entry._tag)).toEqual(["row", "row", "row"]);
  });
});

describe("U4: a turn footer's facts", () => {
  test("the models that answered, each once in the order they did", () => {
    const rows = rowsFor(
      [
        activity({ body: "a", model: "claude-sonnet-4-5" }),
        { ...call("c1", "fetch_page"), model: "claude-sonnet-4-5" },
        activity({ body: "b", model: "claude-haiku-4-5" }),
        activity({ body: "c", model: "claude-sonnet-4-5" }),
      ],
      false,
    );
    expect(turnModels({ rows })).toEqual([
      "claude-sonnet-4-5",
      "claude-haiku-4-5",
    ]);
    expect(turnModels({ rows: [] })).toEqual([]);
  });

  test("the turn ends at its last item, a folded result included", () => {
    const rows = rowsFor(
      [
        activity({ body: "a", at: AT + 1_000 }),
        { ...call("c1", "fetch_page"), at: AT + 2_000 },
        { ...result("c1", false), at: AT + 9_000 },
      ],
      false,
    );
    expect(turnEndedAt({ rows })).toBe(AT + 9_000);
    expect(turnEndedAt({ rows: [] })).toBeUndefined();
  });

  test("a turn holding an item whose end the harness did not keep has no end, so no length", () => {
    // A6 U4 review: a message the harness never marked completed is replayed at its start.
    const rows = rowsFor(
      [
        activity({ body: "a", at: AT + 1_000 }),
        activity({ body: "b", at: AT + 2_000, endUnknown: true }),
      ],
      false,
    );
    expect(turnEndedAt({ rows })).toBeUndefined();
  });

  test("a harness note live never draws does not stretch the turn; its error does end it", () => {
    // A harness that stores a `system` entry when the next turn starts, before that turn's message.
    const rows = rowsFor(
      [
        activity({ body: "a", at: AT + 4_000 }),
        activity({
          kind: "turn.other",
          headline: "system",
          body: "Instructions updated: core/codemode",
          at: AT + 19_000,
        }),
      ],
      false,
    );
    expect(turnEndedAt({ rows })).toBe(AT + 4_000);
    const failed = rowsFor(
      [
        activity({ body: "a", at: AT + 4_000 }),
        activity({
          kind: "turn.other",
          headline: "error",
          body: "Free usage limit reached",
          outcome: "failed",
          at: AT + 6_000,
        }),
      ],
      false,
    );
    expect(turnEndedAt({ rows: failed })).toBe(AT + 6_000);
  });

  test("a duration as D4 words it", () => {
    expect(durationLabel(41_000)).toBe("41s");
    expect(durationLabel(400)).toBe("0s");
    expect(durationLabel(125_000)).toBe("2m 05s");
    expect(durationLabel(3_720_000)).toBe("1h 02m");
  });
});

describe("a provider's retry (harness instances, slice 1)", () => {
  test("names the status, the attempt and the wait", () => {
    expect(
      retryNote({ attempt: 3, maxRetries: 10, delayMs: 2_150, status: 429 }),
    ).toBe("The provider refused (429). Retrying, attempt 3 of 10, in 2 s.");
  });
  test("a connection that never answered has no status to name", () => {
    expect(
      retryNote({ attempt: 1, maxRetries: 1, delayMs: 300, status: null }),
    ).toBe("The provider did not answer. Retrying, attempt 1 of 1, in 1 s.");
  });
  test("says nothing with no retry pending", () => {
    expect(retryNote(undefined)).toBe("");
  });
});

/* ── What the goal agent saved, as a card (A26 S4) ──────────────────────────── */

describe("a fact or a constraint saved on the operator's word", () => {
  const RULE = "When the login stops working, pause the goal.";
  const answered = (callId: string, output: string, failed = false) => ({
    ...result(callId, failed),
    output,
  });
  const constraint = (
    callId: string,
    over: Record<string, string> = {},
  ): LiveItem =>
    call(
      callId,
      "save_constraint",
      JSON.stringify({
        kind: "policy",
        rule: RULE,
        operator_words: RULE,
        ...over,
      }),
    );
  const saved = (id: string, was = true) =>
    JSON.stringify({
      saved: was,
      constraint_id: id,
      said: "…",
      others_there: [],
      workers_told: 0,
    });
  const cards = (items: readonly LiveItem[]) =>
    threadEntries(rowsFor(items, false)).map((entry) =>
      entry._tag === "tools"
        ? toolRunCount(entry.summary.count)
        : (entry.saved ?? entry.row.item.kind),
    );

  test("the card breaks out of the run of calls around it", () => {
    expect(
      cards([
        call("c1", "read_task"),
        result("c1", false),
        constraint("c2", { node: "shop.test/admin" }),
        answered("c2", saved("con_1")),
        call(
          "c3",
          "save_fact",
          JSON.stringify({ fact: " Two test logins. ", operator_words: "x" }),
        ),
        answered("c3", '{"saved":true,"fact_id":"fac_1","said":"…"}'),
        call("c4", "read_task"),
        result("c4", false),
      ]),
    ).toEqual([
      "Ran 1 command",
      {
        kind: "constraint",
        id: "con_1",
        text: RULE,
        node: "shop.test/admin",
        rule: "policy",
      },
      { kind: "fact", id: "fac_1", text: "Two test logins.", node: null },
      "Ran 1 command",
    ]);
  });

  test("saved already, refused, in flight, or arguments cut: an ordinary row", () => {
    expect(
      cards([constraint("c1"), answered("c1", saved("con_1", false))]),
    ).toEqual(["Ran 1 command"]);
    expect(
      cards([constraint("c1"), answered("c1", "no such node", true)]),
    ).toEqual(["Ran 1 command"]);
    expect(cards([constraint("c1")])).toEqual(["Ran 1 command"]);
    expect(
      cards([
        call("c1", "save_constraint", '{"kind":"policy","rule":"When t'),
        answered("c1", saved("con_1")),
      ]),
    ).toEqual(["Ran 1 command"]);
  });

  test("an answer cut in its list of other constraints still names what was saved", () => {
    const cut = `{"saved":true,"constraint_id":"con_9","said":"…","others_there":["con_1`;
    expect(cards([constraint("c1"), answered("c1", cut)])).toMatchObject([
      { id: "con_9" },
    ]);
  });

  test("its record is not a second row, and one saved already takes no record", () => {
    const written = record({
      id: "record:evt-con",
      kind: "constraint.written",
      headline: "Constraint written",
    });
    const rows = rowsFor(
      [
        constraint("c1"),
        answered("c1", saved("con_1", false)),
        constraint("c2"),
        answered("c2", saved("con_2")),
        written,
      ],
      true,
    );
    expect(rows.map((row) => [row.item.id === written.id, row.write])).toEqual([
      [false, null],
      [true, "recorded"],
    ]);
  });
});
