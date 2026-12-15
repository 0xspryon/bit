/**
 * A finding intent's report at the MCP endpoints it touches (findings loop F6b-1), over real
 * HTTP against a real SQLite file:
 *
 * - the worker's `submit_report` and `await_report_verdict` reach the review service with
 *   the worker's own caller and its input as sent, and answer what it answers;
 * - the reviewer's endpoint lists `read_finding` and `submit_verdict` and nothing else,
 *   admits only a reviewer's credential, and writes one verdict onto the run's row; a
 *   worker's credential is `401` there, and a reviewer's at the worker's and the triager's;
 * - the triager's `submit_verdict` on a report's triage run writes onto the report's run and
 *   tells the review service, not triage.
 *
 * `run/reportReview.test.ts` owns the service; `persistence/reportStore.test.ts` the writes.
 * The review service here is a stand-in that records what reached it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROLE_TOOLS } from "@bit/prompts";
import { Effect, Layer, ManagedRuntime, Redacted, Scope } from "effect";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseInput } from "../persistence/fixtures";
import type { ReportSubmitInput } from "../persistence/reportStore";
import {
  ObservationStore,
  callerScopeOf,
  type AttemptCaller,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { ReportReview, noReportReview } from "../run/reportReviewApi";
import { Triage, noTriage } from "../run/triageApi";
import {
  PROXY_NOT_LOOKED_UP,
  REPORT_NOT_READ,
  type VerdictAsked,
} from "../run/proxyLookup";
import { McpCredentials } from "./credentials";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-report-tools-"));
const databaseFile = join(directory, "hunt.sqlite");
const TARGET = "target-1";

const BINDING = {
  _tag: "attempt",
  targetId: TARGET,
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;
const CALLER: AttemptCaller = {
  ...BINDING,
  attemptFence: 0,
  callerScope: callerScopeOf(BINDING),
};

/* ── The stand-in review service ──────────────────────────────────────────── */

const submitted: { caller: AttemptCaller; input: ReportSubmitInput }[] = [];
const awaited: string[] = [];
const reviewVerdicts: string[] = [];
const triageVerdicts: string[] = [];
const reviewLookups: string[] = [];
/** The verdict each of those asks named (Follow-ups K). */
const reviewAsked: VerdictAsked[] = [];
/** The report runs whose session made no call but bit's own: each refused once. */
const reviewNotLookedUp = new Set<string>();

const standIn = Layer.succeed(
  ReportReview,
  ReportReview.of({
    ...noReportReview,
    submit: (caller, input) =>
      Effect.sync(() => {
        submitted.push({ caller, input });
        return { reportId: "rpt_standin", state: "received", replayed: false };
      }),
    awaitVerdict: (_caller, reportId) =>
      Effect.sync(() => {
        awaited.push(reportId);
        return {
          reportId,
          answer: "returned",
          state: "returned",
          notes: "Export the response as a proof.",
          findingId: null,
          count: 1,
          next: "Fix it and submit again.",
        };
      }),
    verdictGiven: (runId) =>
      Effect.sync(() => {
        reviewVerdicts.push(runId);
      }),
    // Follow-ups F, A: a report triager's guard is asked of the review service.
    proxyNotLookedUp: (runId, asked) =>
      Effect.sync(() => {
        reviewLookups.push(runId);
        reviewAsked.push(asked);
        return reviewNotLookedUp.delete(runId);
      }),
  }),
);
const triageStandIn = Layer.succeed(
  Triage,
  Triage.of({
    ...noTriage,
    verdictGiven: (runId) =>
      Effect.sync(() => {
        triageVerdicts.push(runId);
      }),
  }),
);

const store = Layer.fresh(ObservationStore.layer(databaseFile));

const testLayer = Layer.unwrap(
  Effect.gen(function* () {
    const review = yield* ReportReview;
    const triage = yield* Triage;
    return ControlPlaneEndpoint.layer({
      workers: Layer.mergeAll(
        Layer.succeed(ReportReview, review),
        Layer.succeed(Triage, triage),
      ),
    });
  }),
).pipe(
  Layer.provideMerge(standIn),
  Layer.provideMerge(triageStandIn),
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(TargetStores.ofStore(TARGET).pipe(Layer.provide(store))),
  Layer.provideMerge(store),
);

const runtime = ManagedRuntime.make(testLayer);
/** The credentials' scope: open for the whole file. */
const grants = Scope.makeUnsafe();

let workerUrl = "";
let triagerUrl = "";
let reviewerUrl = "";
let workerToken = "";
let reviewerToken = "";
let triagerToken = "";

const raw = (statement: string, ...values: string[]) => {
  const db = new Database(databaseFile);
  try {
    db.query(statement).run(...values);
  } finally {
    db.close();
  }
};

const onStore = <A, E>(
  body: (observations: ObservationStore["Service"]) => Effect.Effect<A, E>,
) => runtime.runPromise(Effect.flatMap(ObservationStore, body));

const openRun = (runId: string, reportId: string, stage: "triage" | "review") =>
  onStore((observations) =>
    observations.startReportRun({
      runId,
      reportId,
      stage,
      trigger: "submit",
      definitionId: null,
      harnessSessionId: null,
      instanceId: null,
      driver: null,
      providerId: null,
      modelId: null,
      model: null,
      thinking: null,
    }),
  );

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const observations = yield* ObservationStore;
      yield* observations.seedAttempt({
        ...BINDING,
        goalId: "goal-1",
        goal: "Invoices are private.",
        question: "Can one account read another's invoice?",
        harnessInstanceId: "claude-code",
        providerId: "anthropic",
        modelId: "claude-haiku-4-5",
        modelOptions: null,
      });
    }),
  );
  raw(`UPDATE intents SET kind = 'finding' WHERE id = ?`, BINDING.intentId);
  await runtime.runPromise(
    Effect.gen(function* () {
      const observations = yield* ObservationStore;
      yield* observations.recordObservation(
        CALLER,
        multiCaseInput({
          operationId: "op-obs",
          outcome: "positive",
          requests: [{ caidoId: "185", kind: "sent", identifies: "fixed" }],
        }),
      );
      yield* observations.beginReport(
        CALLER,
        {
          operationId: "op-rpt_a",
          claim: "Alice reads Bob's invoice.",
          impact: "Every invoice is readable.",
          limitations: "Issued invoices only.",
          markerResults: [],
          citedRequests: ["185"],
          reportBody: "Steps.",
          proofPaths: [],
        },
        {
          reportId: "rpt_a",
          snapshotFolder: "/snap/rpt_a",
          proofFiles: [],
          harnessSessionId: "ses_test",
        },
      );
      const endpoint = yield* ControlPlaneEndpoint;
      workerUrl = endpoint.mcpUrl;
      triagerUrl = endpoint.triagerMcpUrl;
      reviewerUrl = endpoint.reviewerMcpUrl;
      const credentials = yield* McpCredentials;
      workerToken = Redacted.value(
        (yield* credentials.issue({ ...BINDING, attemptFence: 0 })).token,
      );
      reviewerToken = Redacted.value(
        (yield* credentials.issue({
          _tag: "reviewer",
          targetId: TARGET,
          reportId: "rpt_a",
          runId: "rrun_review",
        })).token,
      );
      triagerToken = Redacted.value(
        (yield* credentials.issue({
          _tag: "triager",
          targetId: TARGET,
          triageId: "rpt_a",
          runId: "rrun_triage",
        })).token,
      );
    }).pipe(Scope.provide(grants)),
  );
});

afterAll(async () => {
  await runtime.dispose();
});

/* ── MCP over HTTP ────────────────────────────────────────────────────────── */

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

const rpc = async (
  url: string,
  token: string,
  method: "tools/call" | "tools/list",
  params: Record<string, unknown>,
  name?: string,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {},
  };
};

const call = async (
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
) => {
  const { status, body } = await rpc(
    url,
    token,
    "tools/call",
    { name, arguments: args },
    name,
  );
  const result = body["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const text = result?.content?.[0]?.text ?? "";
  return {
    status,
    isError: result?.isError === true || body["error"] !== undefined,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

const toolNames = async (url: string, token: string) => {
  const { status, body } = await rpc(url, token, "tools/list", {});
  const tools =
    (body["result"] as { tools?: Array<{ name: string }> } | undefined)
      ?.tools ?? [];
  return { status, names: tools.map((tool) => tool.name) };
};

describe("the worker's report tools", () => {
  test("submit_report reaches the review service with the worker's own caller and its input as sent, and answers the receipt", async () => {
    const answer = await call(workerUrl, workerToken, "submit_report", {
      operation_id: "op-1",
      claim: "Alice reads Bob's invoice.",
      impact: "Every invoice is readable.",
      limitations: "Issued invoices only.",
      marker_results: [
        {
          marker: "P1",
          result: "observed",
          request_ids: ["185"],
          note: null,
        },
      ],
      cited_requests: ["185"],
      report_body: "1. GET /invoices/2 (185).",
      proof_paths: ["proofs/185.txt"],
    });
    expect(answer.isError).toBe(false);
    expect(answer.data).toMatchObject({
      report_id: "rpt_standin",
      state: "received",
      replayed: false,
    });
    expect(String(answer.data["next"])).toContain("await_report_verdict");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.caller).toMatchObject({
      _tag: "attempt",
      attemptId: BINDING.attemptId,
      callerScope: CALLER.callerScope,
    });
    expect(submitted[0]?.input).toEqual({
      operationId: "op-1",
      claim: "Alice reads Bob's invoice.",
      impact: "Every invoice is readable.",
      limitations: "Issued invoices only.",
      markerResults: [
        { marker: "P1", result: "observed", requestIds: ["185"] },
      ],
      citedRequests: ["185"],
      reportBody: "1. GET /invoices/2 (185).",
      proofPaths: ["proofs/185.txt"],
    });
  });

  test("await_report_verdict answers what the service answers", async () => {
    const answer = await call(workerUrl, workerToken, "await_report_verdict", {
      report_id: "rpt_standin",
    });
    expect(answer.data).toMatchObject({
      report_id: "rpt_standin",
      verdict: "returned",
      notes: "Export the response as a proof.",
      finding_id: null,
      count: 1,
    });
    expect(awaited).toEqual(["rpt_standin"]);
  });
});

describe("the report reviewer's endpoint", () => {
  test("lists its role's two tools and nothing else; a worker's credential is 401 there, and a reviewer's at the worker's and the triager's", async () => {
    const listed = await toolNames(reviewerUrl, reviewerToken);
    expect(listed.status).toBe(200);
    expect([...listed.names].sort()).toEqual(
      [...ROLE_TOOLS.report_reviewer].sort(),
    );
    expect((await toolNames(reviewerUrl, workerToken)).status).toBe(401);
    expect((await toolNames(reviewerUrl, triagerToken)).status).toBe(401);
    expect((await toolNames(workerUrl, reviewerToken)).status).toBe(401);
    expect((await toolNames(triagerUrl, reviewerToken)).status).toBe(401);
  });

  test("submit_verdict writes one verdict onto its run, tells the service, and refuses another report's id and an empty return", async () => {
    // The report's triage first: the triager's run on it, through the triager's endpoint.
    await openRun("rrun_triage", "rpt_a", "triage");
    const triaged = await call(triagerUrl, triagerToken, "submit_verdict", {
      observation_id: "rpt_a",
      verdict: "valid",
      reason: "185 shows Bob's invoice.",
    });
    expect(triaged.isError).toBe(false);
    expect(triaged.data).toMatchObject({ verdict: "valid", replayed: false });
    expect(reviewVerdicts).toEqual(["rrun_triage"]);
    expect(triageVerdicts).toEqual([]);
    await onStore((observations) =>
      Effect.gen(function* () {
        yield* observations.finishReportRun("rrun_triage");
        yield* observations.settleReportRun("rrun_triage", (id) => `/f/${id}`);
      }),
    );

    await openRun("rrun_review", "rpt_a", "review");
    const wrong = await call(reviewerUrl, reviewerToken, "submit_verdict", {
      report_id: "rpt_b",
      verdict: "accepted",
      notes: "",
    });
    expect(wrong.isError).toBe(true);
    expect(wrong.data["reason"]).toBe("invalid");
    const empty = await call(reviewerUrl, reviewerToken, "submit_verdict", {
      report_id: "rpt_a",
      verdict: "returned",
      notes: "  ",
    });
    expect(empty.isError).toBe(true);
    expect(empty.data["reason"]).toBe("invalid");
    const taken = await call(reviewerUrl, reviewerToken, "submit_verdict", {
      report_id: "rpt_a",
      verdict: "returned",
      notes: "Impact: show a second invoice.",
    });
    expect(taken.data).toMatchObject({ verdict: "returned", replayed: false });
    const again = await call(reviewerUrl, reviewerToken, "submit_verdict", {
      report_id: "rpt_a",
      verdict: "accepted",
      notes: "",
    });
    expect(again.data).toMatchObject({ verdict: "returned", replayed: true });
    const run = await onStore((observations) =>
      observations.reportRun("rrun_review"),
    );
    expect(run).toMatchObject({
      verdict: "returned",
      reason: "Impact: show a second invoice.",
    });
    expect(reviewVerdicts).toEqual([
      "rrun_triage",
      "rrun_review",
      "rrun_review",
    ]);
  });
});

describe("a report triager's verdict from a session that never looked (Follow-ups F, A; Follow-ups J, R1-L2)", () => {
  test("is put to the review service, not the triage service: refused with the one line when it never looked, taken the next time", async () => {
    // rpt_a back to waiting for its triage, its earlier runs closed: the last test of the
    // file, so nothing after it reads the report.
    raw(
      `UPDATE report_runs SET ended_at = 1 WHERE report_id = ? AND ended_at IS NULL`,
      "rpt_a",
    );
    raw(
      `UPDATE report_submissions SET state = 'received' WHERE id = ?`,
      "rpt_a",
    );
    await openRun("rrun_lookup", "rpt_a", "triage");
    reviewLookups.length = 0;
    reviewNotLookedUp.add("rrun_lookup");
    const token = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({
          _tag: "triager",
          targetId: TARGET,
          triageId: "rpt_a",
          runId: "rrun_lookup",
        }),
      ).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    );
    const refused = await call(triagerUrl, token, "submit_verdict", {
      observation_id: "rpt_a",
      verdict: "couldnt_check",
      reason: "the caido read tools are not loaded in this session",
      cause: "proxy_unreachable",
    });
    expect(refused.isError).toBe(true);
    expect(refused.data["detail"]).toBe(PROXY_NOT_LOOKED_UP);
    expect(
      (await onStore((observations) => observations.reportRun("rrun_lookup")))
        ?.verdict ?? null,
    ).toBeNull();
    const taken = await call(triagerUrl, token, "submit_verdict", {
      observation_id: "rpt_a",
      verdict: "couldnt_check",
      reason: "no proxy tool after a tool search",
      cause: "proxy_unreachable",
    });
    expect(taken.isError).toBe(false);
    expect(taken.data).toMatchObject({ verdict: "couldnt_check" });
    expect(reviewLookups).toEqual(["rrun_lookup", "rrun_lookup"]);
  });
  test("a dismissal from a session that never looked is refused the same way: an untied session is no reason to dismiss unread (Follow-ups J, R1-L2)", async () => {
    raw(
      `UPDATE report_runs SET ended_at = 1 WHERE report_id = ? AND ended_at IS NULL`,
      "rpt_a",
    );
    raw(
      `UPDATE report_submissions SET state = 'received' WHERE id = ?`,
      "rpt_a",
    );
    await openRun("rrun_lookup_dismissed", "rpt_a", "triage");
    reviewLookups.length = 0;
    reviewNotLookedUp.add("rrun_lookup_dismissed");
    const token = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({
          _tag: "triager",
          targetId: TARGET,
          triageId: "rpt_a",
          runId: "rrun_lookup_dismissed",
        }),
      ).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    );
    const dismissal = {
      observation_id: "rpt_a",
      verdict: "dismissed",
      reason: "no cited request ties sid=9f2 to the second account",
    };
    const refused = await call(triagerUrl, token, "submit_verdict", dismissal);
    expect(refused.isError).toBe(true);
    expect(refused.data["detail"]).toBe(PROXY_NOT_LOOKED_UP);
    expect(
      (
        await onStore((observations) =>
          observations.reportRun("rrun_lookup_dismissed"),
        )
      )?.verdict ?? null,
    ).toBeNull();
    const taken = await call(triagerUrl, token, "submit_verdict", dismissal);
    expect(taken.isError).toBe(false);
    expect(taken.data).toMatchObject({ verdict: "dismissed" });
    expect(reviewLookups).toEqual([
      "rrun_lookup_dismissed",
      "rrun_lookup_dismissed",
    ]);
  });
  test("a valid from a session that never looked is refused the same way, and the guard is told it is a valid (fuj R1-n2; Follow-ups K)", async () => {
    raw(
      `UPDATE report_runs SET ended_at = 1 WHERE report_id = ? AND ended_at IS NULL`,
      "rpt_a",
    );
    raw(
      `UPDATE report_submissions SET state = 'received' WHERE id = ?`,
      "rpt_a",
    );
    await openRun("rrun_lookup_valid", "rpt_a", "triage");
    reviewLookups.length = 0;
    reviewAsked.length = 0;
    reviewNotLookedUp.add("rrun_lookup_valid");
    const token = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({
          _tag: "triager",
          targetId: TARGET,
          triageId: "rpt_a",
          runId: "rrun_lookup_valid",
        }),
      ).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    );
    const verdict = {
      observation_id: "rpt_a",
      verdict: "valid",
      reason: "185 shows invoice 2 to the second account",
    };
    const refused = await call(triagerUrl, token, "submit_verdict", verdict);
    expect(refused.isError).toBe(true);
    expect(refused.data["detail"]).toBe(PROXY_NOT_LOOKED_UP);
    expect(
      (
        await onStore((observations) =>
          observations.reportRun("rrun_lookup_valid"),
        )
      )?.verdict ?? null,
    ).toBeNull();
    const taken = await call(triagerUrl, token, "submit_verdict", verdict);
    expect(taken.isError).toBe(false);
    expect(taken.data).toMatchObject({ verdict: "valid" });
    expect(reviewLookups).toEqual(["rrun_lookup_valid", "rrun_lookup_valid"]);
    expect(reviewAsked).toEqual([
      { verdict: "valid", cause: null },
      { verdict: "valid", cause: null },
    ]);
  });
});

describe("a report reviewer's verdict from a session that has not read report.md and the cited requests (Follow-ups M, item 4)", () => {
  test("is put to the review service, refused once with its own line and nothing written, and taken the next time", async () => {
    raw(
      `UPDATE report_runs SET ended_at = 1 WHERE report_id = ? AND ended_at IS NULL`,
      "rpt_a",
    );
    raw(
      `UPDATE report_submissions SET state = 'reviewing' WHERE id = ?`,
      "rpt_a",
    );
    await openRun("rrun_review_read", "rpt_a", "review");
    reviewLookups.length = 0;
    reviewAsked.length = 0;
    reviewNotLookedUp.add("rrun_review_read");
    const token = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.issue({
          _tag: "reviewer",
          targetId: TARGET,
          reportId: "rpt_a",
          runId: "rrun_review_read",
        }),
      ).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    );
    const verdict = { report_id: "rpt_a", verdict: "accepted", notes: "" };
    const refused = await call(reviewerUrl, token, "submit_verdict", verdict);
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("invalid");
    expect(refused.data["detail"]).toBe(REPORT_NOT_READ);
    expect(REPORT_NOT_READ).toStartWith(
      "you have not read report.md and every cited request",
    );
    expect(
      (
        await onStore((observations) =>
          observations.reportRun("rrun_review_read"),
        )
      )?.verdict ?? null,
    ).toBeNull();
    const taken = await call(reviewerUrl, token, "submit_verdict", verdict);
    expect(taken.isError).toBe(false);
    expect(taken.data).toMatchObject({ verdict: "accepted", replayed: false });
    expect(reviewLookups).toEqual(["rrun_review_read", "rrun_review_read"]);
    expect(reviewAsked).toEqual([
      { verdict: "accepted", cause: null },
      { verdict: "accepted", cause: null },
    ]);
  });
});
