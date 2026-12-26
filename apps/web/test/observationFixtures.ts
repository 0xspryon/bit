/**
 * The observations both suites read (the Observations page, and an observation's own page):
 * the rows of one page of the list with a positive in each triage state, and a case-based
 * record in full.
 */
import type {
  CaseBasedObservation,
  TargetObservationDetail,
  TargetObservationRow,
  TargetObservationsView,
} from "@bit/contracts";

export const NOW = Date.now();

export const row = (
  sequence: number,
  over: Partial<TargetObservationRow> = {},
): TargetObservationRow => ({
  observationId: `obs_${String(sequence)}`,
  sequence,
  outcome: "negative",
  testedClaim: `Claim ${String(sequence)}.`,
  resultLine: `Result ${String(sequence)}.`,
  goalId: "goal_1",
  goalTitle: "IDOR across customers",
  recordedAt: NOW - sequence * 60_000,
  ...over,
});

export const ROWS: readonly TargetObservationRow[] = [
  row(148, { goalId: "goal_2", goalTitle: "Session handling" }),
  row(147, {
    outcome: "positive",
    triage: {
      triageId: "tri_147",
      status: "valid",
      cause: null,
      decidedBy: "triager",
      reason: null,
      contested: {
        decidedBy: "operator",
        requestIds: ["344"],
        reason: "not the owner",
      },
    },
  }),
  row(146, {
    outcome: "inconclusive",
    inconclusiveReason: "rate_limited",
    resultLine: null,
  }),
  row(145, {
    outcome: "positive",
    triage: {
      triageId: "tri_145",
      status: "pending",
      cause: "triager_failed",
      decidedBy: null,
      reason: null,
    },
  }),
  row(144, {
    outcome: "positive",
    triage: {
      triageId: "tri_144",
      status: "dismissed",
      cause: null,
      decidedBy: "operator",
      reason: "The response is the caller's own profile.",
    },
  }),
  row(143, {
    outcome: "positive",
    triage: {
      triageId: "tri_143",
      status: "checking",
      cause: "timed_out",
      decidedBy: null,
      reason: null,
    },
  }),
];

export const page = (
  rows: readonly TargetObservationRow[],
  over: Partial<TargetObservationsView> = {},
): TargetObservationsView => ({
  observations: rows,
  total: rows.length,
  all: rows.length,
  page: 1,
  pageSize: 25,
  goals: [
    { goalId: "goal_2", title: "Session handling" },
    { goalId: "goal_1", title: "IDOR across customers" },
  ],
  ...over,
});

export const caseBased = (of: TargetObservationRow): CaseBasedObservation => ({
  _tag: "caseBased",
  observationId: of.observationId,
  sequence: of.sequence,
  testedClaim: of.testedClaim,
  outcome: of.outcome,
  resultLine: of.resultLine,
  interpretation: "Order reads are not tied to the session's customer.",
  limitations: ["Sequential ids only."],
  untestedDimensions: ["PUT on the same path"],
  provenance: {
    targetId: "acme-corp",
    intentId: "int_1",
    attemptId: "att_1a298dd0c4",
    harnessSessionId: "ses_1",
    workerId: "worker-1",
    recordedAt: of.recordedAt,
  },
  requests: [
    {
      caidoId: "343",
      kind: "sent",
      whyNotReplayed: null,
      identifies: "cust_b",
    },
    {
      caidoId: "331",
      kind: "referenced",
      whyNotReplayed: "placed by customer A before the attempt",
    },
  ],
  setup: "Two customers were signed in through the shop's own login.",
  cases: [
    {
      id: "C2",
      purpose: "Another customer reads it",
      actors: [
        {
          id: "cust_b",
          account: "customer.b@shop.test",
          role: "customer",
          clientIdentity: "browser profile B",
        },
      ],
      relationships: [
        { subject: "cust_a", relation: "owns", object: "order 1042" },
      ],
      actions: [
        {
          actorId: "cust_b",
          endpoint: "/api/orders/1042",
          method: "GET",
          description: "Read customer A's order with customer B's session.",
          requestCount: 2,
          observedBehavior: "Both requests came back 200 with the same body.",
          evidenceRefs: ["#344", "#345"],
        },
      ],
      configuration: "cust_b's session cookie",
      windowStart: of.recordedAt - 120_000,
      windowEnd: of.recordedAt - 60_000,
      testBounds: "The same order id, read by a customer who does not own it.",
      limitations: ["No order in another shop was tried."],
    },
  ],
});

export const detailOf = (
  of: TargetObservationRow,
  over: Partial<TargetObservationDetail> = {},
): TargetObservationDetail => ({
  row: of,
  observation: caseBased(of),
  dimensions: [
    {
      address: `${of.observationId}#u0`,
      text: "PUT on the same path",
      about: "GET 127.0.0.1:4990/api/orders/{id}",
    },
  ],
  assets: [
    {
      assetId: "ast_1",
      kind: "endpoint",
      identity: "GET 127.0.0.1:4990/api/orders/1042",
      relation: "tested",
      nodePath: "GET 127.0.0.1:4990/api/orders/{id}",
    },
  ],
  placedOn: "127.0.0.1:4990/api/orders",
  connections: [],
  intent: {
    intentId: "int_1",
    question: "Can customer B read customer A's order?",
  },
  attempt: {
    attemptId: "att_1a298dd0c4",
    definitionId: "pentester",
    running: false,
  },
  ...over,
});
