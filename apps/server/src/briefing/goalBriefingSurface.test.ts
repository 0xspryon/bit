/**
 * The goal briefing by attack surface (goal port G2, the operator's decisions of
 * 2026-11-21), against real stored rows: every observation named, bodies selected, the
 * rest one `read_observation` away; superseded observations, the conclusive/inconclusive
 * exception, flows, repetition under each asset, unlinked observations in Records, path-id
 * grouping, and the order that sets emphasis. One fixture goal is pinned as golden text.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservationAssetInput } from "@bit/contracts";
import { Effect } from "effect";

import { multiCaseInput } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { buildGoalBriefing } from "./goalBriefing";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-surface-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const TARGET = "target-1";
const GOAL = "goal-1";
const OBJECTIVE = "Find where the shop's checkout trusts the client.";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };
const SHOP = "http://shop.test:8080";

type Store = ObservationStore["Service"];

const callerFor = (intentId: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-${intentId}`,
  targetId: TARGET,
  intentId,
  attemptId: `attempt-${intentId}`,
  harnessSessionId: `ses_attempt-${intentId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const seedIntent = (store: Store, intentId: string, question: string) =>
  Effect.as(
    store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: OBJECTIVE,
      intentId,
      question,
      attemptId: `attempt-${intentId}`,
      workerId: "worker-1",
      harnessInstanceId: "claude-code",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      modelOptions: null,
      harnessSessionId: `ses_attempt-${intentId}`,
    }),
    callerFor(intentId),
  );

const withGoal = <A, E>(
  use: (store: Store) => Effect.Effect<A, E, ObservationStore>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* store.openGoal(HOST, {
          operationId: "open-goal-1",
          goalId: GOAL,
          title: OBJECTIVE,
        });
        return yield* use(store);
      }).pipe(Effect.provide(ObservationStore.layer(newDatabasePath()))),
    ),
  );

const tested = (path: string, method = "POST"): ObservationAssetInput => ({
  url: `${SHOP}${path}`,
  method,
  relation: "tested",
});
const used = (path: string, method = "POST"): ObservationAssetInput => ({
  url: `${SHOP}${path}`,
  method,
  relation: "used",
});

/** One observation: a claim, an outcome, its links, and no untested dimension unless given. */
const observe = (
  store: Store,
  caller: AttemptCaller,
  operationId: string,
  testedClaim: string,
  outcome: "positive" | "negative" | "inconclusive",
  assets: readonly ObservationAssetInput[],
  untestedDimensions: readonly string[] = [],
) =>
  Effect.map(
    store.recordObservation(
      caller,
      multiCaseInput({
        operationId,
        testedClaim,
        outcome,
        untestedDimensions: [...untestedDimensions],
        ...(assets.length === 0 ? {} : { assets: [...assets] }),
      }),
    ),
    (recorded) => recorded.observationId,
  );

/**
 * The fixture goal. Before its one settled round: a coupon claim recorded twice (the
 * second supersedes the first), an IDOR claim over two order ids with an open dimension,
 * and a cart claim. After the round: the cart claim again (it supersedes the earlier one,
 * which an open intent anchors to), the coupon claim inconclusive (it cannot supersede the
 * conclusive one), a four-step flow, an observation with no link and one on the host.
 */
const fixture = (store: Store) =>
  Effect.gen(function* () {
    yield* store.addScopeEntry(HOST, {
      effect: "in",
      kind: "host",
      value: "shop.test",
      source: "operator",
    });
    const coupon = yield* seedIntent(
      store,
      "intent-coupon",
      "Can a used coupon be applied again?",
    );
    const orders = yield* seedIntent(
      store,
      "intent-orders",
      "Can one customer read another customer's order?",
    );
    const o1 = yield* observe(
      store,
      coupon,
      "o1",
      "A used coupon is refused at checkout.",
      "negative",
      [used("/login"), tested("/cart/coupon")],
    );
    const o2 = yield* observe(
      store,
      coupon,
      "o2",
      "a used coupon is refused   at checkout",
      "positive",
      [used("/login"), tested("/cart/coupon")],
    );
    const o3 = yield* observe(
      store,
      orders,
      "o3",
      "GET /api/orders/{id} returns another customer's order.",
      "positive",
      [
        used("/login"),
        tested("/api/orders/1", "GET"),
        tested("/api/orders/2", "GET"),
      ],
      ["The same with an admin session."],
    );
    const o4 = yield* observe(
      store,
      orders,
      "o4",
      "The cart total is recomputed on every change.",
      "negative",
      [tested("/cart")],
    );
    yield* store.openRound(HOST, {
      goalId: GOAL,
      roundId: "round-1",
      budget: 2,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
    });
    yield* store.settleRound("round-1", "settled", { _tag: "supervisor" });
    // An open intent anchored to o4: open work builds on it.
    yield* store.addIntent(HOST, {
      operationId: "add-cart",
      goalId: GOAL,
      intentId: "intent-cart",
      question: "Does the cart trust a client-sent total?",
      anchorObservationIds: [o4],
      addressesDimension: null,
    });
    const o5 = yield* observe(
      store,
      orders,
      "o5",
      "The cart total is recomputed on every change",
      "positive",
      [tested("/cart")],
    );
    const o6 = yield* observe(
      store,
      coupon,
      "o6",
      "A used coupon is refused at checkout.",
      "inconclusive",
      [tested("/cart/coupon")],
    );
    const o7 = yield* observe(
      store,
      orders,
      "o7",
      "Checkout completes with a zero total after stacking coupons.",
      "positive",
      [
        used("/login"),
        tested("/cart"),
        tested("/checkout"),
        tested("/api/orders/7", "GET"),
      ],
    );
    const o8 = yield* observe(
      store,
      orders,
      "o8",
      "The admin panel is not reachable without a session.",
      "negative",
      [],
    );
    const o9 = yield* observe(
      store,
      coupon,
      "o9",
      "The shop sends HSTS.",
      "inconclusive",
      [{ url: `${SHOP}/`, relation: "tested" }],
    );
    return { ids: { o1, o2, o3, o4, o5, o6, o7, o8, o9 } };
  });

const OPENING =
  "WHY THIS ROUND STARTED: the operator asked for it (Plan next).\n\nWHAT CHANGED SINCE ROUND 1 ENDED";

const built = () =>
  withGoal((store) =>
    Effect.gen(function* () {
      const { ids } = yield* fixture(store);
      const prepared = yield* buildGoalBriefing(GOAL, undefined, {
        opening: OPENING,
      });
      return { ids, prepared };
    }),
  );

describe("the goal briefing by attack surface (goal port G2)", () => {
  test("every observation is named; the bodies in Records are the new, the latest, the ones open work builds on and the unlinked; the rest are condensed", async () => {
    const { ids, prepared } = await built();
    const { briefing, rendered } = prepared;
    const because = new Map(
      briefing.index.map((entry) => [entry.observationId, entry.recordBecause]),
    );
    expect(briefing.index.map((entry) => entry.observationId)).toEqual(
      Object.values(ids),
    );
    expect(because.get(ids.o1)).toEqual([]);
    expect(because.get(ids.o2)).toEqual(["latest"]);
    expect(because.get(ids.o3)).toEqual(["latest", "open_work"]);
    expect(because.get(ids.o4)).toEqual(["open_work"]);
    expect(because.get(ids.o5)).toEqual(["since_last_round", "latest"]);
    expect(because.get(ids.o6)).toEqual(["since_last_round", "latest"]);
    expect(because.get(ids.o8)).toEqual(["since_last_round", "unlinked"]);
    expect(briefing.condensedObservationIds).toEqual([ids.o1]);
    // Named everywhere, printed in full only where selected.
    for (const id of Object.values(ids)) expect(rendered).toContain(id);
    const records = rendered.slice(rendered.indexOf("## Records"));
    expect(records).not.toContain(`### ${ids.o1} `);
    expect(records).toContain(`### ${ids.o4} `);
    expect(records).toContain("— in full: open work builds on it");
    expect(rendered).toContain(
      "Observations named: 9. In full under Records: 8. Condensed to their line: 1.",
    );
  });

  test("a later observation on the same assets with the same claim supersedes an earlier one — never a conclusive one by an inconclusive one", async () => {
    const { ids, prepared } = await built();
    const by = new Map(
      prepared.briefing.index.map((entry) => [
        entry.observationId,
        entry.supersededBy,
      ]),
    );
    // Case and whitespace and the trailing stop are not part of a claim.
    expect(by.get(ids.o1)).toBe(ids.o2);
    expect(by.get(ids.o4)).toBe(ids.o5);
    // o6 is inconclusive: it supersedes neither the positive o2 nor the negative o1.
    expect(by.get(ids.o2)).toBeNull();
    expect(by.get(ids.o6)).toBeNull();
    // Different assets (/api/orders/1 and /2 against /7) and different claims: nothing.
    expect(by.get(ids.o3)).toBeNull();
    expect(by.get(ids.o7)).toBeNull();
    // An unlinked observation is never superseded.
    expect(by.get(ids.o8)).toBeNull();
    expect(prepared.rendered).toContain(
      `${ids.o1} · negative · tested · as alice/end-user+anonymous · A used coupon is refused at checkout. · [flow: POST /login → POST /cart/coupon] · superseded by ${ids.o2} · condensed`,
    );
  });

  test("an observation's line repeats under every asset it links; a multi-asset line names its flow in the order sent; id-only paths share one {id} line", async () => {
    const { ids, prepared } = await built();
    const { rendered, briefing } = prepared;
    const flow =
      "[flow: POST /login → POST /cart → POST /checkout → GET /api/orders/{id}]";
    const lines = rendered
      .split("\n")
      .filter((line) => line.includes(ids.o7) && line.startsWith("- "));
    // login, cart, checkout and the orders template: four assets, four lines.
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toContain(flow);
    expect(
      briefing.index.find((entry) => entry.observationId === ids.o3)?.flow,
    ).toEqual(["POST /login", "GET /api/orders/{id}"]);
    // /api/orders/1, /2 and /7 are three assets under one display line.
    const orders = briefing.coverage[0]?.endpoints.find((endpoint) =>
      endpoint.label.startsWith("GET /api/orders"),
    );
    expect(orders?.label).toBe("GET /api/orders/{id}");
    expect(orders?.members.map((member) => member.path)).toEqual([
      "/api/orders/1",
      "/api/orders/2",
      "/api/orders/7",
    ]);
    expect(orders?.lines.map((line) => line.members)).toEqual([
      ["/api/orders/1", "/api/orders/2"],
      ["/api/orders/7"],
    ]);
    expect(rendered).toMatch(
      /^#### GET \/api\/orders\/\{id\} — 3 endpoints: \/api\/orders\/1 \[[^\]]+\], \/api\/orders\/2 \[[^\]]+\], \/api\/orders\/7 \[[^\]]+\]$/m,
    );
    // The host link is a line under the host itself.
    expect(
      briefing.coverage[0]?.lines.map((line) => line.observationId),
    ).toEqual([ids.o9]);
  });

  test("an observation that links no asset is named in the index and printed in full under Records", async () => {
    const { ids, prepared } = await built();
    const { rendered } = prepared;
    const coverage = rendered.slice(
      rendered.indexOf("## Coverage index"),
      rendered.indexOf("## Records"),
    );
    expect(coverage).toContain("### Observations that link no asset (1)");
    expect(coverage).toContain(
      `- ${ids.o8} · negative · as alice/end-user+anonymous · The admin panel is not reachable without a session. · in Records`,
    );
    expect(rendered.slice(rendered.indexOf("## Records"))).toContain(
      `### ${ids.o8} (sequence`,
    );
  });

  test("the order sets the emphasis: goal, why and what changed; open questions and intents; the coverage index and its hint; Records; the preparation status", async () => {
    const { prepared } = await built();
    const { rendered } = prepared;
    const order = [
      "Objective (the broad aim",
      "## Why this round started and what changed",
      "WHY THIS ROUND STARTED: the operator asked for it (Plan next).",
      "## Open questions carried forward",
      "## Intents already under this goal",
      "## Coverage index — a reference, not a to-do",
      "## Untested known endpoints",
      "## Records",
      "## Preparation status",
    ].map((needle) => rendered.indexOf(needle));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Dimensions stay with the observation that raised them, never under an endpoint.
    const coverage = rendered.slice(
      rendered.indexOf("## Coverage index"),
      rendered.indexOf("## Records"),
    );
    expect(coverage).not.toContain("The same with an admin session.");
    expect(rendered).not.toMatch(/next endpoint/i);
  });

  test("golden: the fixture goal's briefing, text for text", async () => {
    const { prepared } = await built();
    // Asset ids are minted at random: numbered in order of first appearance instead.
    const seen = new Map<string, string>();
    const text = prepared.rendered.replace(/asset_[0-9A-Za-z_-]+/g, (id) => {
      const known = seen.get(id);
      if (known !== undefined) return known;
      const named = `asset_<${String(seen.size + 1)}>`;
      seen.set(id, named);
      return named;
    });
    const path = join(import.meta.dir, "goalBriefing.golden.txt");
    if (process.env["BIT_UPDATE_GOLDEN"] === "1") writeFileSync(path, text);
    expect(text).toBe(readFileSync(path, "utf8"));
    expect(prepared.briefing.sizeChars).toBe(prepared.rendered.length);
  });
});

/** One observation under one case whose single actor is `account` (null: unauthenticated). */
const observeAs = (
  store: Store,
  caller: AttemptCaller,
  operationId: string,
  testedClaim: string,
  outcome: "positive" | "negative" | "inconclusive",
  account: string | null,
  assets: readonly ObservationAssetInput[],
) => {
  const base = multiCaseInput();
  const first = base.cases[0];
  return Effect.map(
    store.recordObservation(
      caller,
      multiCaseInput({
        operationId,
        testedClaim,
        outcome,
        untestedDimensions: [],
        cases: [
          {
            ...first,
            actors: [
              {
                id: "fixed",
                account,
                role: null,
                clientIdentity: "a browser session",
              },
            ],
          },
        ],
        ...(assets.length === 0 ? {} : { assets: [...assets] }),
      }),
    ),
    (recorded) => recorded.observationId,
  );
};

const settledRound = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    yield* store.openRound(HOST, {
      goalId: GOAL,
      roundId,
      budget: 1,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
    });
    yield* store.settleRound(roundId, "settled", { _tag: "supervisor" });
  });

describe("G2 fix 1 against stored rows (the operator, 2026-11-21)", () => {
  test("the review's pair: a positive as bob is not superseded by a later negative as an anonymous caller; each line names its actors", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const orders = yield* seedIntent(store, "intent-orders", "IDOR?");
        const claim =
          "Another shopper's order can be read through GET /api/orders/{id}.";
        const asBob = yield* observeAs(
          store,
          orders,
          "bob",
          claim,
          "positive",
          "bob",
          [tested("/api/orders/1", "GET")],
        );
        const anonymous = yield* observeAs(
          store,
          orders,
          "anon",
          claim,
          "negative",
          null,
          [tested("/api/orders/1", "GET")],
        );
        yield* settledRound(store, "round-1");
        return { asBob, anonymous, prepared: yield* buildGoalBriefing(GOAL) };
      }),
    );
    const { briefing, rendered } = read.prepared;
    expect(briefing.index.map((entry) => entry.supersededBy)).toEqual([
      null,
      null,
    ]);
    expect(briefing.condensedObservationIds).toEqual([]);
    expect(rendered).toContain(
      `- ${read.asBob} · positive · tested · as bob · ${"Another shopper's order can be read through GET /api/orders/{id}."} · in Records`,
    );
    expect(rendered).toContain(
      `- ${read.anonymous} · negative · tested · anonymous · ${"Another shopper's order can be read through GET /api/orders/{id}."} · in Records`,
    );
  });

  test("a completed intent's observations from before the previous round: non-positive ones condensed and named with their intent, positives in full, the intent keeps its outcome", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const coupon = yield* seedIntent(
          store,
          "intent-coupon",
          "Coupon reuse?",
        );
        const negative = yield* observeAs(
          store,
          coupon,
          "n",
          "A used coupon is refused.",
          "negative",
          "bob",
          [tested("/cart/coupon")],
        );
        const unsure = yield* observeAs(
          store,
          coupon,
          "u",
          "Coupon codes are case-blind.",
          "inconclusive",
          "bob",
          [tested("/cart/coupon")],
        );
        const positive = yield* observeAs(
          store,
          coupon,
          "p",
          "Two coupons stack.",
          "positive",
          "bob",
          [tested("/cart/coupon")],
        );
        const bare = yield* observeAs(
          store,
          coupon,
          "b",
          "The admin panel needs a session.",
          "negative",
          null,
          [],
        );
        yield* store.endChain({
          intentId: "intent-coupon",
          heldBy: null,
          status: "completed_positive",
          kind: undefined,
          payload: {},
        });
        const before = yield* buildGoalBriefing(GOAL);
        yield* settledRound(store, "round-1");
        // Recorded after the round under the same settled intent: what changed, in full.
        const late = yield* observeAs(
          store,
          coupon,
          "l",
          "Coupons expire.",
          "negative",
          "bob",
          [tested("/cart/coupon")],
        );
        return {
          ids: { negative, unsure, positive, bare, late },
          before,
          after: yield* buildGoalBriefing(GOAL),
        };
      }),
    );
    const { ids } = read;
    // The goal's first round: everything is since the goal began, nothing condenses.
    expect(read.before.briefing.condensedObservationIds).toEqual([]);
    const { briefing, rendered } = read.after;
    expect(briefing.condensedObservationIds).toEqual([
      ids.negative,
      ids.unsure,
      ids.bare,
    ]);
    const because = new Map(
      briefing.index.map((entry) => [entry.observationId, entry.recordBecause]),
    );
    expect(because.get(ids.positive)).toEqual(["latest"]);
    expect(because.get(ids.late)).toEqual(["since_last_round", "latest"]);
    expect(rendered).toContain(
      `- ${ids.negative} · negative · tested · as bob · A used coupon is refused. · condensed: intent intent-coupon is settled`,
    );
    expect(rendered).toContain(
      `- ${ids.bare} · negative · anonymous · The admin panel needs a session. · condensed: intent intent-coupon is settled`,
    );
    const records = rendered.slice(rendered.indexOf("## Records"));
    expect(records).toContain(`### ${ids.positive} `);
    expect(records).toContain(`### ${ids.late} `);
    expect(records).not.toContain(`### ${ids.negative} `);
    expect(records).not.toContain(`### ${ids.bare} `);
    expect(rendered).toContain("- [completed_positive] intent-coupon");
    expect(rendered).toContain(
      "Completed · Positive — Coupon reuse? (intent-coupon)",
    );
  });

  test("the challengers' briefing is measured against the ceiling too", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const coupon = yield* seedIntent(
          store,
          "intent-coupon",
          "Coupon reuse?",
        );
        yield* observeAs(
          store,
          coupon,
          "n",
          "A used coupon is refused.",
          "negative",
          "bob",
          [tested("/cart/coupon")],
        );
        const plain = yield* buildGoalBriefing(GOAL, undefined, {
          opening: "short",
          challengerOpening: "short too",
        });
        const ceiling = plain.rendered.length + 100;
        const fits = yield* buildGoalBriefing(GOAL, ceiling, {
          opening: "short",
          challengerOpening: "short too",
        });
        const over = yield* Effect.flip(
          buildGoalBriefing(GOAL, ceiling, {
            opening: "short",
            challengerOpening: "x".repeat(200),
          }),
        );
        return { fits, over, ceiling };
      }),
    );
    expect(read.fits.challengerRendered).toContain("short too");
    expect(read.fits.rendered).not.toContain("short too");
    expect(read.over._tag).toBe("GoalBriefingTooLarge");
    if (read.over._tag !== "GoalBriefingTooLarge") return;
    expect(read.over.maxChars).toBe(read.ceiling);
    expect(read.over.sizeChars).toBeGreaterThan(read.ceiling);
  });
});

describe("the untested-endpoints hint waits for the goal's first observation (goal port G2, G1 review)", () => {
  test("an empty goal's briefing has no endpoint list to plan from; one observation brings the hint", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        yield* store.addScopeEntry(HOST, {
          effect: "in",
          kind: "host",
          value: "shop.test",
          source: "operator",
        });
        const worker = yield* seedIntent(store, "intent-1", "Coupons?");
        yield* store.recordAsset(worker, {
          operationId: "asset-login",
          kind: "endpoint",
          url: `${SHOP}/login`,
          method: "POST",
          note: "from the route table",
        });
        const before = yield* buildGoalBriefing(GOAL);
        yield* observe(store, worker, "first", "Login works.", "positive", []);
        const after = yield* buildGoalBriefing(GOAL);
        return { before, after };
      }),
    );
    expect(read.before.briefing.untestedEndpoints).toBeUndefined();
    expect(read.before.rendered).not.toContain("Untested known endpoints");
    expect(read.before.rendered).not.toContain("/login");
    expect(read.after.briefing.untestedEndpoints?.inScope).toBe(1);
  });
});
