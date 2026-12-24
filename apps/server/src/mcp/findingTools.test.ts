/**
 * The finding tools over the real endpoints (findings loop F6a): real HTTP, a real SQLite
 * file, each role's own credential.
 *
 * What it pins:
 *
 * - `list_findings` pages the target's findings oldest first, with the next call named, and
 *   refuses a cursor that names no finding;
 * - `read_finding` reads one whole, an older revision read-only, and refuses an unknown id
 *   or revision saying nothing was read;
 * - `update_finding` makes a revision, refuses a base that is not current naming the
 *   current revision, and answers a no-op with no revision;
 * - a worker reads a finding and has neither the list nor the write; a challenger lists.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FindingDetailView } from "@bit/contracts";
import { Effect, Layer, ManagedRuntime, Redacted, Scope } from "effect";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { acceptedReportFor, multiCaseInput } from "../persistence/fixtures";
import {
  ObservationStore,
  callerScopeOf,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { readFindingAnswer } from "./findingTools";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-finding-tools-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-1";
const ROUND = "rnd-1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;

const attemptCaller = (attemptId: string, intentId: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: callerScopeOf({ _tag: "attempt", targetId: TARGET, attemptId }),
  targetId: TARGET,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const store = Layer.fresh(ObservationStore.layer(databaseFile));
const runtime = ManagedRuntime.make(
  ControlPlaneEndpoint.layer({}).pipe(
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provideMerge(TargetStores.ofStore(TARGET).pipe(Layer.provide(store))),
    Layer.provideMerge(store),
  ),
);
const grants = Scope.makeUnsafe();

const withStore = <A, E>(
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, use));

const raw = (statement: string, ...values: unknown[]) => {
  const db = new Database(databaseFile);
  try {
    db.query(statement).run(...(values as never[]));
  } finally {
    db.close();
  }
};

/** A finding intent run to Positive: claimed, a positive recorded, its report accepted, ended. */
const confirm = (intentId: string, attemptId: string, question: string) =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Each account sees only its own invoices.",
        intentId,
        question,
        attemptId,
        workerId: "worker-1",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: `ses_${attemptId}`,
        chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
      });
      raw(`UPDATE intents SET kind = 'finding' WHERE id = ?`, intentId);
      yield* store.claimIntent(HOST, intentId, attemptId);
      const recorded = yield* store.recordObservation(
        attemptCaller(attemptId, intentId),
        multiCaseInput({
          operationId: `op-${attemptId}`,
          outcome: "positive",
          requests: [{ caidoId: "5010", kind: "sent", identifies: "fixed" }],
        }),
      );
      // Confirmed only by an accepted report (findings loop F6b-1): its acceptance stores
      // revision 1.
      yield* acceptedReportFor(store, attemptCaller(attemptId, intentId), [
        "5010",
      ]);
      raw(
        `UPDATE attempts SET end_at = 1, end_verdict = 'positive' WHERE id = ?`,
        attemptId,
      );
      yield* store.settleAttempt(attemptId, "succeeded");
      yield* store.endChain({
        intentId,
        heldBy: attemptId,
        status: "completed_positive",
        kind: "intent.completed",
        payload: { chainRun: 1 },
      });
      return recorded.observationId;
    }),
  );

let plannerUrl = "";
let challengerUrl = "";
let workerUrl = "";
let roundToken = "";
let challengerToken = "";
let workerToken = "";
let observationId = "";

const issue = (grant: Parameters<McpCredentials["Service"]["issue"]>[0]) =>
  runtime.runPromise(
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue(grant).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    ),
  );

beforeAll(async () => {
  observationId = await confirm(
    "intent-a",
    "att-a",
    "GET /api/invoices/{id} returns another account's invoice.",
  );
  await confirm(
    "intent-b",
    "att-b",
    "PATCH /api/invoices/{id} edits another account's invoice.",
  );
  await withStore((store) =>
    Effect.gen(function* () {
      yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        budget: 5,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        harnessSessionId: `ses_${ROUND}`,
      });
      // A running worker, whose credential reads a finding.
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Each account sees only its own invoices.",
        intentId: "intent-w",
        question: "Does the export include other accounts' invoices?",
        attemptId: "att-w",
        workerId: "worker-1",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: "ses_att-w",
      });
    }),
  );
  const endpoint = await runtime.runPromise(ControlPlaneEndpoint);
  plannerUrl = endpoint.plannerMcpUrl;
  challengerUrl = endpoint.challengerMcpUrl;
  workerUrl = endpoint.mcpUrl;
  roundToken = await issue({
    _tag: "round",
    targetId: TARGET,
    goalId: GOAL,
    roundId: ROUND,
    roundFence: 0,
  });
  challengerToken = await issue({
    _tag: "challenger",
    targetId: TARGET,
    goalId: GOAL,
    roundId: ROUND,
    stage: 1,
    roundFence: 0,
  });
  workerToken = await issue({
    _tag: "attempt",
    targetId: TARGET,
    intentId: "intent-w",
    attemptId: "att-w",
    harnessSessionId: "ses_att-w",
    workerId: "worker-1",
    attemptFence: 0,
  });
});

afterAll(async () => {
  await runtime.dispose();
  // The folder is left for the system's own temp cleaning: no recursive delete here.
});

/* ── MCP over HTTP ────────────────────────────────────────────────────────── */

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly isError: boolean;
  readonly text: string;
  readonly data: Record<string, unknown>;
}

const callWith = async (
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const rawText = await response.text();
  const body = rawText.startsWith("{")
    ? (JSON.parse(rawText) as Record<string, unknown>)
    : {};
  const result = body["result"] as
    { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const error = body["error"] as { message?: string } | undefined;
  const text = result?.content?.[0]?.text ?? error?.message ?? "";
  return {
    isError: result?.isError === true || error !== undefined,
    text,
    data: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {},
  };
};

const planner = (name: string, args: Record<string, unknown>) =>
  callWith(plannerUrl, roundToken, name, args);

describe("list_findings", () => {
  test("pages the target's findings oldest first, naming the next call; a made-up cursor is refused", async () => {
    const first = await planner("list_findings", { limit: 1 });
    expect(first.isError).toBe(false);
    expect(first.data["total"]).toBe(2);
    expect(first.data["remaining"]).toBe(1);
    expect(first.data["cursor"]).toBe("F-1");
    expect(String(first.data["next"])).toContain(
      'list_findings(after: "F-1", limit: 1)',
    );
    expect(first.data["findings"]).toEqual([
      {
        finding_id: "F-1",
        revision: 1,
        status: "live",
        withdraw_reason: null,
        // Its report came with it (findings loop F6b-1).
        report: "report current",
        claim: "GET /api/invoices/{id} returns another account's invoice.",
        source_goal_id: GOAL,
        source_intent_id: "intent-a",
      },
    ]);
    const second = await planner("list_findings", { after: "F-1" });
    expect(
      (second.data["findings"] as Array<{ finding_id: string }>).map(
        (each) => each.finding_id,
      ),
    ).toEqual(["F-2"]);
    expect(second.data["next"]).toBeNull();
    const made = await planner("list_findings", { after: "F-77" });
    expect(made.isError).toBe(true);
    expect(made.text).toContain("'F-77' is not a finding of target target-1");
    expect(made.text).toContain("Nothing was read.");
  });

  test("a challenger lists them too", async () => {
    const listed = await callWith(
      challengerUrl,
      challengerToken,
      "list_findings",
      {},
    );
    expect(listed.isError).toBe(false);
    expect(listed.data["total"]).toBe(2);
  });
});

describe("read_finding and update_finding", () => {
  test("reads one whole; updates on the current base; refuses a stale base naming the current revision; a no-op makes none", async () => {
    const read = await planner("read_finding", { finding_id: "F-1" });
    expect(read.isError).toBe(false);
    expect(read.data["current_revision"]).toBe(1);
    expect(read.data["shown"]).toMatchObject({
      revision: 1,
      observation_ids: [observationId],
      evidence_ids: ["5010"],
      author: "bit",
      impact: "What an attacker gains.",
    });
    expect(read.data["history"]).toEqual([
      // The fixture's report id counts across the whole run: only its shape is fixed.
      expect.stringMatching(
        /^revision 1 · bit · Confirmed: bit's reviewer accepted report rpt_fixture_\d+\.$/,
      ),
    ]);

    const updated = await planner("update_finding", {
      operation_id: "op-u1",
      finding_id: "F-1",
      base_revision: 1,
      limitations: "Only issued invoices; drafts answer 404.",
      what_changed: "Limitation from the draft-invoice observation.",
    });
    expect(updated.isError).toBe(false);
    expect(updated.data).toMatchObject({
      finding_id: "F-1",
      revision: 2,
      changed: true,
      replayed: false,
    });

    const stale = await planner("update_finding", {
      operation_id: "op-u2",
      finding_id: "F-1",
      base_revision: 1,
      impact: "Reads totals.",
      what_changed: "Impact.",
    });
    expect(stale.isError).toBe(true);
    expect(stale.data["reason"]).toBe("base_revision");
    expect(stale.text).toContain("is at revision 2");
    expect(stale.text).toContain("nothing was recorded");

    const noop = await planner("update_finding", {
      operation_id: "op-u3",
      finding_id: "F-1",
      base_revision: 2,
      limitations: "Only issued invoices; drafts answer 404.",
      what_changed: "Same again.",
    });
    expect(noop.data).toMatchObject({ revision: 2, changed: false });
    expect(String(noop.data["note"])).toContain("no revision was made");

    const old = await planner("read_finding", {
      finding_id: "F-1",
      revision: 1,
    });
    expect(old.data["current_revision"]).toBe(2);
    expect(old.data["shown"]).toMatchObject({
      revision: 1,
      limitations: "What was not shown.",
    });

    const unknownRevision = await planner("read_finding", {
      finding_id: "F-1",
      revision: 3,
    });
    expect(unknownRevision.isError).toBe(true);
    expect(unknownRevision.data["reason"]).toBe("unknown_revision");
    const unknown = await planner("read_finding", { finding_id: "F-9" });
    expect(unknown.data["reason"]).toBe("unknown_finding");
    expect(unknown.text).toContain("nothing was read");
    const badIds = await planner("update_finding", {
      operation_id: "op-u4",
      finding_id: "F-2",
      base_revision: 1,
      evidence_ids: ["9999"],
      what_changed: "Wrong request.",
    });
    expect(badIds.data["reason"]).toBe("unknown_ids");
  });

  test("a withdrawn finding reads with its withdrawal as the newest history line (L2)", async () => {
    await withStore((store) =>
      store.withdrawFinding(TARGET, "F-2", "A duplicate of F-1."),
    );
    const read = await planner("read_finding", { finding_id: "F-2" });
    expect(read.data["status"]).toBe("withdrawn");
    const history = read.data["history"] as string[];
    expect(history[0]).toStartWith("withdrawn by the operator · ");
    expect(history[0]).toContain('"A duplicate of F-1."');
    expect(history.slice(1)).toEqual([
      // The fixture's report id counts across the whole run: only its shape is fixed.
      expect.stringMatching(
        /^revision 1 · bit · Confirmed: bit's reviewer accepted report rpt_fixture_\d+\.$/,
      ),
    ]);
    expect(read.data["contested_requests"]).toEqual([]);
  });

  test("a worker reads a finding, and is offered neither the list nor the write", async () => {
    const read = await callWith(workerUrl, workerToken, "read_finding", {
      finding_id: "F-2",
    });
    expect(read.isError).toBe(false);
    expect(read.data["finding_id"]).toBe("F-2");
    for (const name of ["list_findings", "update_finding"]) {
      const offered = await callWith(workerUrl, workerToken, name, {});
      expect(offered.isError).toBe(true);
    }
  });
});

/** A detail as the store answers it, for `read_finding`'s own lines (F6a review 1, L2, L3). */
const detailOf = (over: {
  readonly withdrawnAt?: number | null;
  readonly withdrawReason?: string | null;
}): FindingDetailView => {
  const revision = (n: number, whatChanged: string) => ({
    revision: n,
    claim: "GET /api/invoices/{id} returns another account's invoice.",
    impact: null,
    limitations: null,
    observationIds: ["obs-1", "obs-2"],
    evidenceIds: ["5010", "5011", "6001"],
    author: n === 1 ? ("bit" as const) : ("planner" as const),
    roundId: n === 1 ? null : "rnd-1",
    harnessSessionId: null,
    whatChanged,
    createdAt: 1,
  });
  return {
    finding: {
      findingId: "F-1",
      number: 1,
      claim: "GET /api/invoices/{id} returns another account's invoice.",
      revision: 2,
      createdAt: 1,
      withdrawnAt: over.withdrawnAt ?? null,
      withdrawReason: over.withdrawReason ?? null,
      report: { state: "none", sourceRevision: null, needsOperator: false },
      sourceGoal: { goalId: GOAL, title: "Isolation", ended: false },
      sourceIntent: { intentId: "intent-a", question: "q" },
      sourceAttemptId: "att-2",
    },
    shown: revision(2, "Limitation added."),
    history: [revision(2, "Limitation added."), revision(1, "Confirmed.")],
    report: null,
    intent: {
      intentId: "intent-a",
      goalId: GOAL,
      question: "q",
      status: "completed_positive",
      createdAt: 1,
      goalEndedAt: null,
    },
    builtOn: [],
    markers: [],
    attempts: [],
    observations: [
      {
        observationId: "obs-1",
        goalId: GOAL,
        goalTitle: "Isolation",
        goalEnded: false,
        intentId: "intent-a",
        outcome: "positive",
        line: "Bob's invoice came back to alice.",
        contested: {
          reason: LONG_REASON,
          decidedBy: "triager",
          requestIds: ["5010"],
        },
      },
      {
        observationId: "obs-2",
        goalId: GOAL,
        goalTitle: "Isolation",
        goalEnded: false,
        intentId: "intent-a",
        outcome: "positive",
        line: "6001 returned account B's invoice.",
      },
    ],
  };
};

/** A triager's reason over 200 characters, whose *why* comes last (F6a review 2, L1). */
const LONG_REASON =
  "Request 5010 is a GET of /api/invoices/inv_77 sent with alice's session cookie, and its response is a 200 carrying an invoice whose owner field reads alice and whose total is 12.00 EUR. So it shows the caller's own invoice, not bob's: the claim that bob's invoice came back is not shown.";

describe("read_finding's lines", () => {
  test("a withdrawal is its own history line, newest, with who, when and why — and not a revision (L2)", () => {
    const at = Date.UTC(2026, 11, 9, 10, 30);
    const answer = readFindingAnswer(
      detailOf({ withdrawnAt: at, withdrawReason: "Known issue #4502." }),
    );
    expect(answer.history).toEqual([
      'withdrawn by the operator · 2026-12-09T10:30:00.000Z · "Known issue #4502." · not a revision: revision 2 stays the current one',
      "revision 2 · planner, round rnd-1 · Limitation added.",
      "revision 1 · bit · Confirmed.",
    ]);
    expect(answer.current_revision).toBe(2);
    // A live finding has no such line.
    expect(readFindingAnswer(detailOf({})).history).toHaveLength(2);
  });

  test("a contested observation carries the mark with the reason whole, once; the request line only points at it (L3; F6a review 2, L1)", () => {
    expect(LONG_REASON.length).toBeGreaterThan(200);
    const answer = readFindingAnswer(detailOf({}));
    const mark = `contested by its attempt's result check: the triager dismissed the result its attempt ended with over request 5010 — "${LONG_REASON}"`;
    expect(answer.observations).toEqual([
      `- [obs-1] positive — Bob's invoice came back to alice. · ${mark}`,
      "- [obs-2] positive — 6001 returned account B's invoice.",
    ]);
    expect(answer.contested_requests).toEqual([
      "- 5010, cited by obs-1: contested — see the mark on obs-1",
    ]);
    // The reason is printed once in the whole answer.
    expect(JSON.stringify(answer).split("is not shown.").length - 1).toBe(1);
    // Nothing is left out: the shown revision still names every id.
    expect(answer.shown.evidence_ids).toEqual(["5010", "5011", "6001"]);
  });

  test("a request the shown revision no longer cites is no longer flagged; its observation keeps the mark (F6a review 2, n1)", () => {
    const detail = detailOf({});
    const answer = readFindingAnswer({
      ...detail,
      shown: { ...detail.shown, evidenceIds: ["5011", "6001"] },
    });
    expect(answer.contested_requests).toEqual([]);
    expect(answer.observations[0]).toContain(
      "contested by its attempt's result check",
    );
  });
});
