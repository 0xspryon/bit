/**
 * The Observations page (A17, round obev), mounted against a real `App` over the
 * hand-written control plane: the rows as the server sends them, a positive's five triage
 * states in bit's words (a dismissed positive never reads as a plain green one), the filters
 * the page passes to the server, the empty and no-match states, the panel with the triage
 * card, and the live re-read of the list and the rail's count. Asserted on strings, never on
 * nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  CaseBasedObservation,
  TargetObservationDetail,
  TargetObservationRow,
  TargetObservationsView,
} from "@bit/contracts";

import { App, OBSERVATIONS_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import Observations from "../../src/lib/screens/Observations.svelte";
import { pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  liveCursor,
  liveItem,
  ok,
  targetSummary,
  targetView,
  triageView,
} from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

const NOW = Date.now();

const row = (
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

const ROWS: readonly TargetObservationRow[] = [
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

const page = (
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

const caseBased = (of: TargetObservationRow): CaseBasedObservation => ({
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

const detailOf = (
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

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const show = async (arrange: (fake: FakeServer) => void = () => {}) => {
  const fake = new FakeServer();
  fake.observationsPage = page(ROWS);
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.toSection("observations");
  await settle();
  mounted = mountInto(Observations, { app });
  await settle();
  return { app, fake, clock };
};

const text = (selector: string): string =>
  document.querySelector(selector)?.textContent?.replace(/\s+/gu, " ").trim() ??
  "";
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map(
    (node) => node.textContent?.replace(/\s+/gu, " ").trim() ?? "",
  );
const lastCall = (fake: FakeServer, method: "observations") =>
  fake.calls.filter((call) => call.method === method).at(-1)?.args[2] as
    Record<string, unknown> | undefined;

describe("the list", () => {
  test("the rows in the server's order, newest first, each with what its record holds", async () => {
    await show();
    expect(all(".row .seq")).toEqual([
      "#148",
      "#147",
      "#146",
      "#145",
      "#144",
      "#143",
    ]);
    expect(text('[data-observation="obs_148"] .goal')).toBe("Session handling");
    expect(text('[data-observation="obs_146"] .reason')).toBe("Rate-limited");
    expect(text('[data-observation="obs_146"] .result')).toBe("No result line");
    expect(text("[data-count]")).toBe("6 observations");
  });

  test("a positive's triage in bit's words: valid, pending with its cause, being checked, dismissed by you with the reason, contested", async () => {
    await show();
    expect(text('[data-observation="obs_147"] [data-triage]')).toBe("valid");
    expect(text('[data-observation="obs_147"] [data-contested]')).toBe(
      "!Contested: you dismissed the result over #344.",
    );
    expect(text('[data-observation="obs_145"] [data-triage]')).toBe(
      "!pending · triager failed",
    );
    expect(text('[data-observation="obs_143"] [data-triage]')).toBe(
      "being checked",
    );
    expect(text('[data-observation="obs_144"] [data-triage]')).toBe(
      "dismissed by you · The response is the caller's own profile.",
    );
  });

  test("a dismissed positive never reads as a plain green positive", async () => {
    await show();
    const pill = document.querySelector('[data-observation="obs_144"] .pill');
    expect(pill?.getAttribute("data-pill")).toBe("dismissed");
    expect(pill?.className).toContain("dismissed");
    // The others are still positives.
    expect(
      document
        .querySelector('[data-observation="obs_147"] .pill')
        ?.getAttribute("data-pill"),
    ).toBe("positive");
  });
});

describe("the filters run on the server", () => {
  test("outcome, Triage pending, goal and search each reach the read, back on page 1", async () => {
    const { app, fake } = await show();
    app.observations.setPage(2);
    await settle();
    expect(lastCall(fake, "observations")).toMatchObject({ page: 2 });

    const pending = document.querySelector('[data-outcome="triage_pending"]');
    expect(pending?.textContent?.trim()).toBe("Triage pending");
    click(pending as Element);
    await settle();
    expect(lastCall(fake, "observations")).toMatchObject({
      outcome: "triage_pending",
      page: 1,
    });
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/observations?outcome=triage_pending",
    );

    app.observations.setFilters({ goal: "goal_2" });
    await settle();
    expect(lastCall(fake, "observations")).toMatchObject({
      outcome: "triage_pending",
      goal: "goal_2",
      page: 1,
    });

    const input = document.querySelector<HTMLInputElement>(".search input");
    input!.value = "refund";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    expect(lastCall(fake, "observations")).toMatchObject({ q: "refund" });
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/observations?q=refund&outcome=triage_pending&goal=goal_2",
    );
  });

  test("the empty target, and a filter that matches nothing with one way out", async () => {
    const { fake, app } = await show((fake) => {
      fake.observationsPage = page([], { total: 0, all: 0 });
    });
    expect(text("[data-empty] h2")).toBe("No observations yet");
    expect(document.querySelector(".pager")).toBeNull();

    fake.observationsPage = page([], { total: 0, all: 148 });
    app.observations.setFilters({
      q: "refund",
      outcome: "inconclusive",
      goal: "goal_2",
    });
    await settle();
    expect(text("[data-no-match] p")).toBe(
      "Nothing matches “refund” among inconclusive observations in Session handling.",
    );
    expect(text("[data-count]")).toBe("0 of 148");
    expect(document.querySelector(".pager")).toBeNull();
    fake.observationsPage = page(ROWS);
    click(document.querySelector("[data-no-match] .clear") as Element);
    await settle();
    expect(lastCall(fake, "observations")).toMatchObject({
      outcome: undefined,
      goal: undefined,
    });
    expect(all(".row .seq")).toHaveLength(6);
  });
});

describe("the panel", () => {
  test("a case-based record in full: actors, the case and its action, cited requests naming the actor, assets and links", async () => {
    const { app } = await show((fake) => {
      const of = ROWS[0]!;
      fake.observationDetails.set(of.observationId, detailOf(of));
    });
    click(document.querySelector('[data-observation="obs_148"]') as Element);
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/observations?o=obs_148");
    expect(text(".panel h2")).toBe("Claim 148.");
    expect(text('[data-format="caseBased"] h3')).toBe("Test · case-based");
    expect(text('[data-case="C2"] .action-head')).toBe(
      "cust_b GET /api/orders/1042 2 requests",
    );
    expect(text("[data-identifies]")).toBe("identifies cust_b");
    expect(text("[data-requests] li:nth-child(2) .block")).toBe(
      "not replayed · placed by customer A before the attempt",
    );
    expect(all(".panel .links a")).toEqual([
      "Session handling",
      "Can customer B read customer A's order?",
      "pentester · att_1a298dd0…",
    ]);
    // No single "Node" link: the dimension and the asset link their nodes.
    expect(all(".panel .links dt")).not.toContain("Node");
    expect(text(".panel .node-link")).toBe(
      "GET 127.0.0.1:4990/api/orders/{id}",
    );
    // Where the claim sits: one link to that node on the graph.
    expect(text("[data-placed-on]")).toBe("127.0.0.1:4990/api/orders");
    const placed = document.querySelector("[data-placed-on] a");
    expect(placed?.getAttribute("href")).toBe(
      pathOf({
        kind: "surface",
        targetId: "acme-corp",
        ...(ROWS[0]!.goalId === null ? {} : { goal: ROWS[0]!.goalId }),
        node: "127.0.0.1:4990/api/orders",
      }),
    );
    expect(placed?.getAttribute("href")).toContain("surface");
  });

  test("an observation recorded without a node shows no Placed on", async () => {
    await show((fake) => {
      const of = ROWS[0]!;
      fake.observationDetails.set(
        of.observationId,
        detailOf(of, { placedOn: null }),
      );
    });
    click(document.querySelector('[data-observation="obs_148"]') as Element);
    await settle();
    expect(text(".panel h2")).toBe("Claim 148.");
    expect(document.querySelector("[data-placed-on]")).toBeNull();
  });

  test("a pending positive gets the triage card; Mark valid sends the existing call", async () => {
    const pending = ROWS[3]!;
    const { fake } = await show((fake) => {
      fake.observationDetails.set(
        pending.observationId,
        detailOf(pending, {
          triage: triageView({
            triageId: "tri_145",
            observationId: pending.observationId,
            cause: "triager_failed",
          }),
        }),
      );
    });
    click(document.querySelector('[data-observation="obs_145"]') as Element);
    await settle();
    expect(text(".panel .triage-card .head strong")).toBe("Triage pending");
    const buttons = all(".panel .triage-card button");
    expect(buttons).toContain("Re-triage");
    expect(buttons).toContain("Mark valid");
    expect(buttons).toContain("Dismiss…");
    const markValid = [
      ...document.querySelectorAll(".panel .triage-card button"),
    ].find((button) => button.textContent?.trim() === "Mark valid");
    click(markValid as Element);
    await settle();
    // Mark valid asks to confirm first, as on the intent page.
    expect(text(".panel .triage-card .follows")).toBe(
      "You are confirming this without the triager.",
    );
    const confirm = [
      ...document.querySelectorAll(".panel .triage-card button"),
    ].find((button) => button.textContent?.trim() === "Mark valid");
    click(confirm as Element);
    await settle();
    expect(fake.countOf("markTriageValid")).toBe(1);
  });

  test("a dismissed positive's box says dismissed by you, with the reason", async () => {
    const dismissed = ROWS[4]!;
    await show((fake) => {
      fake.observationDetails.set(dismissed.observationId, detailOf(dismissed));
    });
    click(document.querySelector('[data-observation="obs_144"]') as Element);
    await settle();
    expect(
      document
        .querySelector("[data-triage-word]")
        ?.getAttribute("data-triage-word"),
    ).toBe("dismissed by you · The response is the caller's own profile.");
    expect(text('[data-triage-box="dismissed"] dd')).toBe("You");
  });
});

describe("live", () => {
  test("a new observation reaches the open page and the rail's count without a reload", async () => {
    const { app, fake, clock } = await show((fake) => {
      fake.onTarget = (_baseUrl, targetId) =>
        ok(
          targetView(targetSummary({ id: targetId, name: targetId }), {
            observations: 6,
          }),
        );
    });
    const rail = mountInto(Sidebar, { app });
    await settle();
    expect(app.navCount("observations")).toBe(6);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();

    // The worker records #149.
    fake.observationsPage = page([row(149, { recordedAt: NOW }), ...ROWS]);
    fake.onTarget = (_baseUrl, targetId) =>
      ok(
        targetView(targetSummary({ id: targetId, name: targetId }), {
          observations: 7,
        }),
      );
    fake.watch.send(
      liveItem({ id: "record:o1", sequence: 1, kind: "observation.recorded" }),
    );
    await settle();
    const timers = clock.live.filter(
      (armed) => armed.ms === OBSERVATIONS_REFRESH_MS,
    );
    expect(timers).toHaveLength(1);
    timers[0]?.fire();
    await settle();
    expect(all(".row .seq")[0]).toBe("#149");
    expect(app.navCount("observations")).toBe(7);
    expect(
      rail.target.querySelector('[data-item="observations"]')?.textContent,
    ).toContain("7");
    rail.destroy();
  });

  test("a triage change re-reads the list: a pending positive marked valid", async () => {
    const { fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    fake.observationsPage = page(
      ROWS.map((each) =>
        each.observationId === "obs_145"
          ? {
              ...each,
              triage: {
                triageId: "tri_145",
                status: "valid" as const,
                cause: null,
                decidedBy: "operator" as const,
                reason: null,
              },
            }
          : each,
      ),
    );
    fake.watch.send(
      liveItem({ id: "record:t1", sequence: 1, kind: "triage.valid" }),
    );
    await settle();
    clock.live
      .filter((armed) => armed.ms === OBSERVATIONS_REFRESH_MS)[0]
      ?.fire();
    await settle();
    expect(text('[data-observation="obs_145"] [data-triage]')).toBe(
      "marked valid by you",
    );
  });
});
