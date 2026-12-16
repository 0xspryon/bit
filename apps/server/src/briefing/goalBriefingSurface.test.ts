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

import type { InconclusiveReason, ObservationAssetInput } from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { sqliteLayer } from "../persistence/sql";
import {
  buildGoalBriefing,
  renderGoalBriefing,
  TASK_BRIEFING_MAX_CHARS,
} from "./goalBriefing";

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

/**
 * The store over a client the test can reach too: the fixture clears one observation's
 * result line, which is what every observation recorded before `0022` looks like.
 */
const storeLayer = (path: string) =>
  ObservationStore.layerWithClient.pipe(Layer.provideMerge(sqliteLayer(path)));

const withGoal = <A, E>(
  use: (
    store: Store,
  ) => Effect.Effect<A, E, ObservationStore | SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* openStartedGoal(store, HOST, {
          operationId: "open-goal-1",
          goalId: GOAL,
          title: OBJECTIVE,
        });
        return yield* use(store);
      }).pipe(Effect.provide(storeLayer(newDatabasePath()))),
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

/**
 * One observation: a claim, an outcome, its links, and no untested dimension unless given.
 * Its result line is `result of <operationId>`.
 */
const observe = (
  store: Store,
  caller: AttemptCaller,
  operationId: string,
  testedClaim: string,
  outcome: "positive" | "negative" | "inconclusive",
  assets: readonly ObservationAssetInput[],
  untestedDimensions: readonly string[] = [],
  /** Why an inconclusive one is inconclusive (findings loop F1); the fixture's `other` if none. */
  inconclusiveReason?: InconclusiveReason,
) =>
  Effect.map(
    store.recordObservation(
      caller,
      multiCaseInput({
        operationId,
        testedClaim,
        outcome,
        ...(inconclusiveReason === undefined ? {} : { inconclusiveReason }),
        resultLine: `result of ${operationId}`,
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
    // o1 is recorded as every observation before `0022` was: with no result line.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE observations SET result_line = NULL WHERE id = ${o1}`;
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
      nodes: ["POST shop.test:8080/cart"],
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
      [],
      "rate_limited",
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
      [],
      "tooling_failure",
    );
    return { ids: { o1, o2, o3, o4, o5, o6, o7, o8, o9 } };
  });

const OPENING =
  "WHY THIS ROUND STARTED: the operator asked for it (Plan next).\n\nWHAT CHANGED SINCE ROUND 1 BEGAN";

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
  /** The `## Observations (N)` section, up to the next heading. */
  const observationSection = (rendered: string): string => {
    const from = rendered.indexOf("## Observations (");
    return rendered.slice(from, rendered.indexOf("\n## ", from + 1));
  };
  /** The `## API structure` section, up to the next `## ` heading. */
  const structureSection = (rendered: string): string => {
    const from = rendered.indexOf("## API structure");
    return rendered.slice(from, rendered.indexOf("\n## ", from + 1));
  };

  test("every observation is named once, on one line, and no body is printed (thin briefing 2)", async () => {
    const { ids, prepared } = await built();
    const { briefing, rendered } = prepared;
    expect(briefing.index.map((entry) => entry.observationId)).toEqual(
      Object.values(ids),
    );
    expect(rendered).not.toContain("## Records");
    expect(rendered).not.toContain("in Records");
    expect(rendered).not.toContain("condensed");
    // No body field reaches the page: not a case, not an interpretation.
    expect(rendered).not.toContain("case case-rotate:");
    expect(rendered).not.toContain("worker interpretation");
    const section = observationSection(rendered);
    expect(section.startsWith("## Observations (9)\n")).toBe(true);
    for (const id of Object.values(ids)) {
      const lines = section
        .split("\n")
        .filter((line) => line.startsWith(`- ${id} · `));
      expect(lines).toHaveLength(1);
      // Named once in the whole briefing as a line of its own.
      expect(
        rendered.split("\n").filter((line) => line.startsWith(`- ${id} · `)),
      ).toHaveLength(1);
    }
    expect(rendered).toContain(
      "Observations named: 9. Full records: read_observation(observation_id).",
    );
  });

  test("a line gives the worker's result, or the tested claim labelled as the claim when none was recorded; what is new since the previous round says so (thin briefing 2)", async () => {
    const { ids, prepared } = await built();
    const lines = observationSection(prepared.rendered).split("\n");
    const lineOf = (id: string) =>
      lines.find((line) => line.startsWith(`- ${id} · `)) ?? "";
    // o1 has no result line (recorded as before 0022): its claim, labelled as the claim.
    expect(lineOf(ids.o1)).toBe(
      `- ${ids.o1} · negative · as alice/end-user+anonymous · tested claim: A used coupon is refused at checkout. · [flow: POST /login → POST /cart/coupon] · superseded by ${ids.o2}`,
    );
    expect(lineOf(ids.o2)).toBe(
      `- ${ids.o2} · positive · as alice/end-user+anonymous · result: result of o2 · [flow: POST /login → POST /cart/coupon]`,
    );
    expect(lineOf(ids.o2)).not.toContain("tested claim:");
    // Recorded after round 1 was briefed: new.
    expect(lineOf(ids.o4)).not.toMatch(/ · new$/);
    for (const id of [ids.o5, ids.o6, ids.o7, ids.o8, ids.o9])
      expect(lineOf(id)).toMatch(/ · new$/);
    expect(lineOf(ids.o5)).toBe(
      `- ${ids.o5} · positive · as alice/end-user+anonymous · result: result of o5 · new`,
    );
    expect(
      prepared.briefing.index.map((entry) => [
        entry.observationId,
        entry.resultLine,
        entry.isNew,
      ]),
    ).toEqual([
      [ids.o1, null, false],
      [ids.o2, "result of o2", false],
      [ids.o3, "result of o3", false],
      [ids.o4, "result of o4", false],
      [ids.o5, "result of o5", true],
      [ids.o6, "result of o6", true],
      [ids.o7, "result of o7", true],
      [ids.o8, "result of o8", true],
      [ids.o9, "result of o9", true],
    ]);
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
  });

  test("the API structure is the tree's skeleton: one line per node this goal has something on, with what it recorded on it and below it and how many live intents name it, and the rest counted — no id, no outcome, no body (surface tree ST2)", async () => {
    const { ids, prepared } = await built();
    const { rendered, briefing } = prepared;
    expect(
      structureSection(rendered)
        .split("\n")
        .filter((line) => line.startsWith("- ")),
    ).toEqual([
      // The host: o9 tested it, and eight of the nine tested something on or below it
      // (o8 links nothing). The fixture's two intents were made before the tree had a
      // node, so they name its first host (ST2 review 1, M1).
      "- shop.test:8080 · 1 observation here, 8 with those below · 2 intents",
      "- GET shop.test:8080/api/orders/{id} · 2 observations",
      "- shop.test:8080/cart · no observations here, 6 below",
      // The open intent names this node.
      "- POST shop.test:8080/cart · 3 observations · 1 intent",
      "- POST shop.test:8080/cart/coupon · 3 observations",
      "- POST shop.test:8080/checkout · 1 observation",
      // /login was only ever used, never tested: the goal has nothing on it or on the
      // path node above it, so the two are counted, not printed (ST2 review 1, L1).
      "- … 2 more nodes under shop.test:8080, no observations",
    ]);
    // Counts only: which observation, and what it found, is one read of the node away.
    for (const id of Object.values(ids))
      expect(structureSection(rendered)).not.toContain(id);
    expect(structureSection(rendered)).not.toContain("positive");
    expect(structureSection(rendered)).not.toContain("[flow:");
    expect(structureSection(rendered)).not.toContain("A used coupon");
    // /api/orders/1, /2 and /7 are three assets on one node, which the tree named.
    expect(
      briefing.structure.find(
        (node) => node.path === "GET shop.test:8080/api/orders/{id}",
      ),
    ).toEqual({
      path: "GET shop.test:8080/api/orders/{id}",
      depth: 4,
      level: "operation",
      observations: 2,
      observationsBelow: 2,
      observationsUnder: 0,
      questions: 0,
      openQuestions: 0,
      intents: 0,
      intentsBelow: 0,
    });
    // Each observation's flow is named once, on its own line.
    expect(
      briefing.index.find((entry) => entry.observationId === ids.o3)?.flow,
    ).toEqual(["POST /login", "GET /api/orders/{id}"]);
    expect(
      rendered
        .split("\n")
        .filter((line) =>
          line.includes(
            "[flow: POST /login → POST /cart → POST /checkout → GET /api/orders/{id}]",
          ),
        ),
    ).toHaveLength(1);
  });

  test("an observation that links no asset is named on its line and under no asset", async () => {
    const { ids, prepared } = await built();
    const { rendered } = prepared;
    expect(observationSection(rendered)).toContain(
      `- ${ids.o8} · negative · as alice/end-user+anonymous · result: result of o8 · new`,
    );
    expect(structureSection(rendered)).not.toContain(ids.o8);
  });

  test("intents say what they are anchored to and address only when they are (thin briefing 2)", async () => {
    const { ids, prepared } = await built();
    const { rendered } = prepared;
    expect(rendered).not.toContain("anchored to: nothing");
    expect(rendered).not.toContain("addresses: no recorded dimension");
    expect(rendered).toContain(`  anchored to: ${ids.o4}`);
  });

  test("the order sets the emphasis: goal, why and what changed; open questions and intents; the observations; the API structure and the untested hint; the preparation status", async () => {
    const { prepared } = await built();
    const { rendered } = prepared;
    const order = [
      "Objective (the broad aim",
      "## Why this round started and what changed",
      "WHY THIS ROUND STARTED: the operator asked for it (Plan next).",
      "## Open questions carried forward",
      "## Intents already under this goal",
      "## Observations (9)",
      "## API structure",
      "## Untested known endpoints",
      "## Preparation status",
    ].map((needle) => rendered.indexOf(needle));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Dimensions stay with the observation that raised them, never under an endpoint.
    expect(structureSection(rendered)).not.toContain(
      "The same with an admin session.",
    );
    expect(rendered).not.toMatch(/next endpoint/i);
  });

  test("the explanations live in the role protocol, not in every briefing: each section is its heading and at most one short line (thin briefing 3)", async () => {
    const { prepared } = await built();
    const { rendered } = prepared;
    for (const gone of [
      "It is not a list of",
      "Nothing in this system closes a question",
      "Every direction that has already been created here",
      "Coverage information, not a to-do",
      "Each is one dimension an observation recorded as untested",
      "nothing has been recorded against these.",
    ])
      expect(rendered).not.toContain(gone);
    // Each heading is followed by a blank line and then its content, not a paragraph.
    for (const heading of [
      "## Open questions carried forward (1)",
      "## Intents already under this goal (3)",
      "## Untested known endpoints (1 of 7 in scope)",
    ]) {
      const after = rendered.slice(rendered.indexOf(heading)).split("\n");
      expect(after[1]).toBe("");
      expect(after[2]?.startsWith("- ") || after[2]?.startsWith("### ")).toBe(
        true,
      );
    }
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
        resultLine: `result of ${operationId}`,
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
    expect(rendered).toContain(
      `- ${read.asBob} · positive · as bob · result: result of bob`,
    );
    expect(rendered).toContain(
      `- ${read.anonymous} · negative · anonymous · result: result of anon`,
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
    // The goal's first round: everything is since the goal began, all new.
    expect(read.before.briefing.index.every((entry) => entry.isNew)).toBe(true);
    const { briefing, rendered } = read.after;
    // A settled intent's observations are named like any other, once each, and no body
    // is printed (thin briefing 2): nothing is condensed, because nothing is in full.
    expect(
      briefing.index.map((entry) => [
        entry.observationId,
        entry.intentSettled,
        entry.isNew,
      ]),
    ).toEqual([
      [ids.negative, true, false],
      [ids.unsure, true, false],
      [ids.positive, true, false],
      [ids.bare, true, false],
      [ids.late, true, true],
    ]);
    expect(rendered).toContain(
      `- ${ids.negative} · negative · as bob · result: result of n`,
    );
    expect(rendered).toContain(
      `- ${ids.bare} · negative · anonymous · result: result of b`,
    );
    expect(rendered).toContain(
      `- ${ids.late} · negative · as bob · result: result of l · new`,
    );
    expect(rendered).not.toContain("## Records");
    // Listed once, in its Completed entry (ST4b, ST3c review 2 RV2-N2).
    expect(rendered).not.toContain("- [completed_positive] intent-coupon");
    expect(rendered).toContain(
      "Completed · Positive — Coupon reuse? (intent-coupon)",
    );
    expect(rendered).toContain(
      `   Observations: ${ids.negative} (negative), ${ids.unsure} (inconclusive (other)), ${ids.positive} (positive), ${ids.bare} (negative), ${ids.late} (negative)`,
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
    // The API structure has the host an intent names and counts what the goal has nothing
    // on (ST2 review 1, L1): the endpoint is not printed anywhere, and read_surface lists it.
    expect(read.before.rendered).toContain(
      "- shop.test:8080 · no observations · 1 intent\n" +
        "- … 2 more nodes under shop.test:8080, no observations",
    );
    expect(read.before.rendered).not.toContain("/login");
    expect(read.after.briefing.untestedEndpoints?.inScope).toBe(1);
  });
});

describe("the briefing reads the surface tree (surface tree ST1)", () => {
  const sectionOf = (rendered: string, heading: string): string => {
    const from = rendered.indexOf(heading);
    return rendered.slice(from, rendered.indexOf("\n## ", from + 1));
  };
  const flowsOf = (rendered: string): readonly string[] =>
    [...rendered.matchAll(/\[flow: ([^\]]+)\]/gu)].map(
      (match) => match[1] ?? "",
    );

  test("an observation that declared operations is named by them in its flow and counted on each operation's node; one that declared none is counted on the endpoint's own", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const worker = yield* seedIntent(store, "intent-1", "Refunds?");
        const graphql = (
          key: string,
          relation: "tested" | "used" = "tested",
        ): ObservationAssetInput => ({
          url: `${SHOP}/graphql`,
          method: "POST",
          relation,
          operation: { protocol: "graphql", key },
        });
        const both = yield* observe(
          store,
          worker,
          "both",
          "refundOrder refunds another shopper's order.",
          "positive",
          [
            used("/login"),
            graphql("Query.orders"),
            graphql("Mutation.refundOrder"),
          ],
        );
        const query = yield* observe(
          store,
          worker,
          "query",
          "orders lists only the caller's orders.",
          "negative",
          [graphql("Query.orders")],
        );
        const plain = yield* observe(
          store,
          worker,
          "plain",
          "The endpoint refuses introspection.",
          "negative",
          [tested("/graphql")],
        );
        return { both, query, plain, built: yield* buildGoalBriefing(GOAL) };
      }),
    );
    const { rendered } = read.built;
    expect(flowsOf(rendered)).toEqual([
      "POST /login → POST /graphql graphql:Query.orders → POST /graphql graphql:Mutation.refundOrder",
    ]);
    expect(
      sectionOf(rendered, "## API structure")
        .split("\n")
        .filter((line) => line.startsWith("- ")),
    ).toEqual([
      "- shop.test:8080 · no observations here, 3 below · 1 intent",
      // `plain` declared no operation: it is on the endpoint itself.
      "- POST shop.test:8080/graphql · 1 observation here, 3 with those below",
      "- POST shop.test:8080/graphql graphql:Mutation.refundOrder · 1 observation",
      // `both` and `query`.
      "- POST shop.test:8080/graphql graphql:Query.orders · 2 observations",
      // /login was only used: it and its operation are counted, not printed.
      "- … 2 more nodes under shop.test:8080, no observations",
    ]);
    expect(new Set([read.both, read.query, read.plain]).size).toBe(3);
  });

  test("an operator's split shows: two order ids the inference put under one {id} are two nodes once one is split out, and one again once merged", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const worker = yield* seedIntent(store, "intent-1", "Orders?");
        yield* observe(store, worker, "a", "Order 1 is private.", "negative", [
          tested("/api/orders/1", "GET"),
          tested("/api/orders/2024", "GET"),
        ]);
        const before = yield* buildGoalBriefing(GOAL);
        yield* store.splitSurfaceTemplate(TARGET, {
          path: "shop.test:8080/api/orders/{id}",
          segments: ["2024"],
        });
        const split = yield* buildGoalBriefing(GOAL);
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: [
            "shop.test:8080/api/orders/2024",
            "shop.test:8080/api/orders/{id}",
          ],
          name: "order",
        });
        return { before, split, merged: yield* buildGoalBriefing(GOAL) };
      }),
    );
    const paths = (rendered: string) =>
      sectionOf(rendered, "## API structure")
        .split("\n")
        .filter((line) => line.startsWith("- "));
    expect(paths(read.before.rendered)).toEqual([
      "- shop.test:8080 · no observations here, 1 below · 1 intent",
      "- GET shop.test:8080/api/orders/{id} · 1 observation",
    ]);
    expect(flowsOf(read.before.rendered)).toEqual([]);
    // Split: the literal is a node of its own beside the template.
    expect(paths(read.split.rendered)).toEqual([
      "- shop.test:8080 · no observations here, 1 below · 1 intent",
      "- shop.test:8080/api/orders · no observations here, 1 below",
      "- GET shop.test:8080/api/orders/2024 · 1 observation",
      "- GET shop.test:8080/api/orders/{id} · 1 observation",
    ]);
    expect(paths(read.merged.rendered)).toEqual([
      "- shop.test:8080 · no observations here, 1 below · 1 intent",
      "- GET shop.test:8080/api/orders/{order} · 1 observation",
    ]);
  });
});

describe("a briefing handed to an agent fits what Claude Code reads whole (ST3c, item 9)", () => {
  /** 180 observations over 6 intents, each with an untested dimension: about 54,000 characters. */
  const large = (fitChars?: number) =>
    withGoal((store) =>
      Effect.gen(function* () {
        for (let i = 0; i < 6; i += 1) {
          const caller = yield* seedIntent(
            store,
            `intent-${String(i)}`,
            `Does the checkout trust field ${String(i)} from the client?`,
          );
          for (let j = 0; j < 30; j += 1)
            yield* observe(
              store,
              caller,
              `op-${String(i)}-${String(j)}`,
              `The server recomputes the price of item ${String(j)} rather than trusting the field the client sends in the cart body.`,
              j % 3 === 0 ? "negative" : "inconclusive",
              [tested(`/cart/items/${String(i * 100 + j)}`)],
              [
                `Whether coupon ${String(j)} stacks with a sale price on item ${String(i)}`,
              ],
            );
        }
        return yield* buildGoalBriefing(GOAL, undefined, {
          opening: OPENING,
          challengerOpening: `${OPENING} (challenger)`,
          ...(fitChars === undefined ? {} : { fitChars }),
        });
      }),
    );

  test("over the budget, the two long lists keep their most useful entries and count the rest with the read that lists them; the rest of the briefing is whole", async () => {
    const whole = await large();
    expect(whole.rendered.length).toBeGreaterThan(TASK_BRIEFING_MAX_CHARS);
    expect(whole.briefing.listed).toBeUndefined();

    const fitted = await large(TASK_BRIEFING_MAX_CHARS);
    expect(fitted.rendered.length).toBeLessThanOrEqual(TASK_BRIEFING_MAX_CHARS);
    expect(fitted.challengerRendered?.length ?? 0).toBeLessThanOrEqual(
      TASK_BRIEFING_MAX_CHARS,
    );
    // Not much less either: the largest share that fits.
    expect(fitted.rendered.length).toBeGreaterThan(
      TASK_BRIEFING_MAX_CHARS - 1_000,
    );
    const listed = fitted.briefing.listed;
    if (listed === undefined) throw new Error("expected a fitted briefing");
    const shown = listed.observationIds.length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(180);
    expect(fitted.rendered).toContain(
      `## Observations (180; ${String(shown)} listed here)`,
    );
    expect(fitted.rendered).toContain(
      `… ${String(180 - shown)} more observations are not listed here, so that this task reaches you in one piece: list_observations() lists every one, oldest first, a page at a time: call it again with after set to the cursor each page answers until remaining is 0. read_observation(observation_id) reads one in full.`,
    );
    const questions = listed.questionAddresses.length;
    expect(fitted.rendered).toContain(
      `## Open questions carried forward (180; ${String(questions)} listed here)`,
    );
    expect(fitted.rendered).toContain(
      `more open questions are not listed here, so that this task reaches you in one piece: list_open_questions() lists every one with its address, oldest first, a page at a time: call it again with after set to the cursor each page answers until remaining is 0.`,
    );
    expect(fitted.rendered).toContain(
      `Observations named: ${String(shown)} of 180.`,
    );
    // Newest first: the last observation recorded is listed, the first one is not.
    const lines = fitted.rendered.split("\n");
    const last = whole.briefing.index.at(-1)?.observationId ?? "";
    const first = whole.briefing.index[0]?.observationId ?? "";
    expect(lines.some((line) => line.startsWith(`- ${last} ·`))).toBe(true);
    expect(lines.some((line) => line.startsWith(`- ${first} ·`))).toBe(false);
    // Everything else is whole: the intents section is the same text in both.
    const section = (text: string) =>
      text.slice(
        text.indexOf("## Intents already under this goal"),
        text.indexOf(
          "\n## ",
          text.indexOf("## Intents already under this goal") + 1,
        ),
      );
    expect(section(fitted.rendered)).toBe(section(whole.rendered));
    // The text is what the briefing renders to.
    expect(renderGoalBriefing(fitted.briefing, { running: "detail" })).toBe(
      fitted.rendered,
    );
  });

  test("under the budget nothing is cut and nothing is said", async () => {
    const fits = await large(1_000_000);
    expect(fits.briefing.listed).toBeUndefined();
    expect(fits.rendered).toBe((await large()).rendered);
    expect(fits.rendered).not.toContain("listed here");
  });
});
