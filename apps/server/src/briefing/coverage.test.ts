/**
 * `coverage.ts`'s rules on their own (goal port G2): what counts as the same claim, the
 * asset rule of superseding, the conclusive/inconclusive exception, id-like path segments,
 * and flows.
 */
import { describe, expect, test } from "bun:test";

import type {
  GoalBriefingIntent,
  Observation,
  ObservationActor,
  ObservationAssetLink,
  OpenQuestion,
} from "@bit/contracts";

import {
  actorRoles,
  actorsText,
  briefedObservations,
  flowOf,
  isIdSegment,
  normalisedClaim,
  oneLineClaim,
  pathTemplate,
  supersededBy,
} from "./coverage";

const link = (
  assetId: string,
  identity: string,
  relation: "tested" | "used" = "tested",
): ObservationAssetLink => ({
  assetId,
  kind: identity.includes(" ") ? "endpoint" : "host",
  identity,
  relation,
});

const CART = link("a-cart", "POST http://shop.test:80/cart");
const COUPON = link("a-coupon", "POST http://shop.test:80/cart/coupon");
const LOGIN_USED = link("a-login", "POST http://shop.test:80/login", "used");

const actor = (
  account: string | null,
  role: string | null = null,
): ObservationActor => ({
  id: account ?? "anon",
  account,
  role,
  clientIdentity: "a browser session",
});
const BOB = [actor("bob")];

let sequence = 0;
const observation = (
  claim: string,
  outcome: Observation["outcome"],
  assets: readonly ObservationAssetLink[],
  options: {
    readonly actors?: readonly ObservationActor[];
    readonly intentId?: string;
  } = {},
): Observation => {
  sequence += 1;
  return {
    _tag: "caseBased",
    observationId: `obs_${String(sequence)}`,
    sequence,
    testedClaim: claim,
    outcome,
    interpretation: "",
    limitations: [],
    untestedDimensions: [],
    provenance: {
      targetId: "t",
      intentId: options.intentId ?? "i",
      attemptId: "a",
      harnessSessionId: "s",
      workerId: "w",
      recordedAt: sequence,
    },
    setup: "",
    cases: [
      {
        id: "c",
        purpose: "",
        actors: [...(options.actors ?? BOB)],
        relationships: [],
        actions: [],
        configuration: "",
        windowStart: 0,
        windowEnd: 0,
        testBounds: "",
        limitations: [],
      },
    ],
    ...(assets.length === 0 ? {} : { assets: [...assets] }),
  } as unknown as Observation;
};

describe("the same claim", () => {
  test("case, whitespace and trailing punctuation are not part of it; words are", () => {
    expect(normalisedClaim("  A used Coupon\nis refused.  ")).toBe(
      normalisedClaim("a used coupon is refused"),
    );
    expect(normalisedClaim("A used coupon is refused!?")).toBe(
      "a used coupon is refused",
    );
    expect(normalisedClaim("A used coupon is refused")).not.toBe(
      normalisedClaim("A used coupon is rejected"),
    );
  });

  test("a claim prints on one line, cut at a word past 200 characters", () => {
    expect(oneLineClaim("one\n  two")).toBe("one two");
    const long = `${"word ".repeat(60)}end`;
    const line = oneLineClaim(long);
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBeLessThanOrEqual(201);
  });
});

describe("superseding", () => {
  test("a later observation that covers every asset the earlier one is about supersedes it; one that covers fewer does not", () => {
    const wide = observation("Totals are server-side", "negative", [
      CART,
      COUPON,
    ]);
    const narrow = observation("totals are server-side.", "positive", [CART]);
    const wider = observation("Totals are server-side", "positive", [
      COUPON,
      CART,
      LOGIN_USED,
    ]);
    const by = supersededBy([wide, narrow, wider]);
    // `narrow` covers only the cart: it does not supersede `wide`, which also tested the
    // coupon; `wider` covers both, and the newest that qualifies is named.
    expect(by.get(wide.observationId)).toBe(wider.observationId);
    expect(by.get(narrow.observationId)).toBe(wider.observationId);
    expect(by.get(wider.observationId)).toBeUndefined();
  });

  test("a conclusive result is never superseded by an inconclusive one; an inconclusive one is superseded by anything later", () => {
    const positive = observation("Claim", "positive", [CART]);
    const unsure = observation("Claim", "inconclusive", [CART]);
    const unsureAgain = observation("Claim", "inconclusive", [CART]);
    const by = supersededBy([positive, unsure, unsureAgain]);
    expect(by.has(positive.observationId)).toBe(false);
    expect(by.get(unsure.observationId)).toBe(unsureAgain.observationId);
    const negative = observation("Claim", "negative", [CART]);
    const after = supersededBy([positive, unsure, unsureAgain, negative]);
    expect(after.get(positive.observationId)).toBe(negative.observationId);
    expect(after.get(unsure.observationId)).toBe(negative.observationId);
  });

  test("an observation that tested nothing is about what it used; one that links nothing is never superseded", () => {
    const usedOnly = observation("Login needs a CSRF token", "positive", [
      LOGIN_USED,
    ]);
    const again = observation("Login needs a CSRF token", "positive", [
      LOGIN_USED,
    ]);
    const bare = observation("No links here", "negative", []);
    const bareAgain = observation("No links here", "negative", []);
    const by = supersededBy([usedOnly, again, bare, bareAgain]);
    expect(by.get(usedOnly.observationId)).toBe(again.observationId);
    expect(by.has(bare.observationId)).toBe(false);
  });

  test("two ids of one path template are different assets: /orders/1 never supersedes /orders/2", () => {
    const one = observation("Reads another user's order", "positive", [
      link("a-1", "GET http://shop.test:80/orders/1"),
    ]);
    const two = observation("Reads another user's order", "negative", [
      link("a-2", "GET http://shop.test:80/orders/2"),
    ]);
    expect(supersededBy([one, two]).size).toBe(0);
  });
});

describe("actor roles (G2 fix 1, the operator, 2026-11-21)", () => {
  test("one label per actor: the account or anonymous, with the role when it says more; normalised, deduplicated, sorted", () => {
    const of = (actors: readonly ObservationActor[]) =>
      actorRoles(observation("c", "positive", [CART], { actors }));
    expect(of([actor("Bob")])).toEqual(["bob"]);
    expect(of([actor(null)])).toEqual(["anonymous"]);
    expect(of([actor("alice", "Shopper")])).toEqual(["alice/shopper"]);
    // A role that only repeats the account adds nothing.
    expect(of([actor("admin", "ADMIN")])).toEqual(["admin"]);
    expect(of([actor("bob"), actor("  ADMIN "), actor("bob")])).toEqual([
      "admin",
      "bob",
    ]);
    // Full-width letters are the same label once NFKC-normalised.
    expect(of([actor("\uFF42\uFF4F\uFF42")])).toEqual(["bob"]);
  });

  test("no actor, or an actor whose account or role reads as nothing, leaves the actors unknown", () => {
    const of = (actors: readonly ObservationActor[]) =>
      actorRoles(observation("c", "positive", [CART], { actors }));
    expect(of([])).toBeUndefined();
    expect(of([actor("  ")])).toBeUndefined();
    expect(of([actor("bob", "")])).toBeUndefined();
  });

  test("a summary-format observation's one label is its account; an empty one is unknown", () => {
    const summary = (account: string) =>
      ({
        ...observation("c", "positive", [CART]),
        _tag: "summary",
        conditions: { account },
      }) as unknown as Observation;
    expect(actorRoles(summary("Bob and Alice"))).toEqual(["bob and alice"]);
    expect(actorRoles(summary(" "))).toBeUndefined();
  });

  test("a line says them: as bob, anonymous, as admin+bob, actors unknown", () => {
    expect(actorsText(["bob"])).toBe("as bob");
    expect(actorsText(["anonymous"])).toBe("anonymous");
    expect(actorsText(["admin", "bob"])).toBe("as admin+bob");
    expect(actorsText([])).toBe("actors unknown");
    expect(actorsText(["x".repeat(80)])).toBe(`as ${"x".repeat(60)}…`);
  });
});

describe("superseding under actors (G2 fix 1)", () => {
  const IDOR =
    "Another shopper's order can be read through GET /api/orders/{id}.";
  const ORDER = link("a-order", "GET http://shop.test:80/api/orders/1");

  test("the review's pair: a positive as bob is not superseded by a later negative as an anonymous caller", () => {
    const asBob = observation(IDOR, "positive", [ORDER], {
      actors: [actor("bob")],
    });
    const anonymous = observation(IDOR, "negative", [ORDER], {
      actors: [actor(null)],
    });
    expect(supersededBy([asBob, anonymous]).size).toBe(0);
    const briefed = briefedObservations({
      observations: [asBob, anonymous],
      intents: [],
      openQuestions: [],
      sinceLastRound: new Set(),
    });
    expect(briefed.map((b) => b.supersededBy)).toEqual([null, null]);
    expect(briefed.map((b) => b.recordBecause)).toEqual([
      ["latest"],
      ["latest"],
    ]);
    expect(briefed.map((b) => actorsText(b.actors))).toEqual([
      "as bob",
      "anonymous",
    ]);
  });

  test("the same set of actors in another order, and differently cased, supersedes", () => {
    const first = observation(IDOR, "positive", [ORDER], {
      actors: [actor("bob"), actor("alice")],
    });
    const second = observation(IDOR, "negative", [ORDER], {
      actors: [actor("Alice"), actor("bob")],
    });
    expect(supersededBy([first, second]).get(first.observationId)).toBe(
      second.observationId,
    );
  });

  test("a role is part of an actor: bob as a shopper is not bob as an admin", () => {
    const shopper = observation(IDOR, "positive", [ORDER], {
      actors: [actor("bob", "shopper")],
    });
    const admin = observation(IDOR, "negative", [ORDER], {
      actors: [actor("bob", "admin")],
    });
    expect(supersededBy([shopper, admin]).size).toBe(0);
  });

  test("actors compare as (account, role) pairs, not labels: an account named alice/shopper is not alice as shopper, and an account named anonymous is not an anonymous caller (G2 fix 2, review 2 nit)", () => {
    const slashed = observation(
      "Coupon reuse is refused",
      "negative",
      [COUPON],
      {
        actors: [actor("alice/shopper")],
      },
    );
    const roled = observation("Coupon reuse is refused", "negative", [COUPON], {
      actors: [actor("alice", "shopper")],
    });
    const named = observation("Coupon reuse is refused", "negative", [COUPON], {
      actors: [actor("anonymous")],
    });
    const unauthenticated = observation(
      "Coupon reuse is refused",
      "negative",
      [COUPON],
      { actors: [actor(null)] },
    );
    // The labels coincide, which is why they are not what is compared.
    expect(actorRoles(slashed)).toEqual(actorRoles(roled));
    expect(actorRoles(named)).toEqual(actorRoles(unauthenticated));
    expect([...supersededBy([slashed, roled, named, unauthenticated])]).toEqual(
      [],
    );
    // The same pair still supersedes, and a role that only says "anonymous" of an
    // unauthenticated caller adds nothing.
    const again = observation("Coupon reuse is refused", "negative", [COUPON], {
      actors: [actor("Alice", "Shopper")],
    });
    const anonymousRole = observation(
      "Coupon reuse is refused",
      "negative",
      [COUPON],
      { actors: [actor(null, "anonymous")] },
    );
    const superseded = supersededBy([
      roled,
      again,
      unauthenticated,
      anonymousRole,
    ]);
    expect(superseded.get(roled.observationId)).toBe(again.observationId);
    expect(superseded.get(unauthenticated.observationId)).toBe(
      anonymousRole.observationId,
    );
  });

  test("unknown actors neither supersede nor are superseded", () => {
    const known = observation(IDOR, "inconclusive", [ORDER]);
    const unknown = observation(IDOR, "negative", [ORDER], { actors: [] });
    const unknownAgain = observation(IDOR, "negative", [ORDER], {
      actors: [],
    });
    expect(supersededBy([known, unknown, unknownAgain]).size).toBe(0);
  });
});

describe("the asset rule, one side at a time (G2 review L3)", () => {
  test("a later observation that covers fewer assets never supersedes a wider earlier one (R02)", () => {
    const wide = observation("Totals are server-side", "negative", [
      CART,
      COUPON,
    ]);
    const narrow = observation("Totals are server-side", "positive", [CART]);
    expect(supersededBy([wide, narrow]).has(wide.observationId)).toBe(false);
  });

  test("an asset the earlier one only used is not part of the comparison (R10)", () => {
    const earlier = observation("Totals are server-side", "negative", [
      LOGIN_USED,
      CART,
    ]);
    const later = observation("Totals are server-side", "positive", [CART]);
    expect(supersededBy([earlier, later]).get(earlier.observationId)).toBe(
      later.observationId,
    );
  });
});

describe("path ids, for display only", () => {
  test("numbers, UUIDs and long hex are ids; words, versions and short hex are not", () => {
    expect(isIdSegment("42")).toBe(true);
    expect(isIdSegment("0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e")).toBe(true);
    expect(isIdSegment("5f2b9c0e1d3a4f6b")).toBe(true);
    expect(isIdSegment("v1")).toBe(false);
    expect(isIdSegment("orders")).toBe(false);
    expect(isIdSegment("beef")).toBe(false);
    expect(pathTemplate("/api/v1/orders/42/items/5f2b9c0e1d3a4f6b")).toBe(
      "/api/v1/orders/{id}/items/{id}",
    );
  });

  test("a flow is the assets in the order sent, ids templated, the host only when it crosses hosts", () => {
    const flow = observation("Flow", "positive", [
      LOGIN_USED,
      CART,
      link("a-o", "GET http://shop.test:80/orders/7"),
    ]);
    expect(flowOf(flow)).toEqual([
      "POST /login",
      "POST /cart",
      "GET /orders/{id}",
    ]);
    const crossing = observation("Flow", "positive", [
      LOGIN_USED,
      link("a-sso", "POST http://sso.test:443/token"),
    ]);
    expect(flowOf(crossing)).toEqual([
      "POST shop.test:80/login",
      "POST sso.test:443/token",
    ]);
  });
});

describe("open questions and the selection (operator, 2026-11-21)", () => {
  const question = (
    raiser: Observation,
    addressers: readonly Observation[] = [],
  ): OpenQuestion =>
    ({
      address: `${raiser.observationId}#0`,
      dimension: "the coupon path under a second account",
      raisedBy: {
        observationId: raiser.observationId,
        sequence: raiser.sequence,
        outcome: raiser.outcome,
        includedInBriefing: true,
      },
      status: "uninvestigated",
      addressedBy: addressers.map((a) => ({
        observationId: a.observationId,
        sequence: a.sequence,
        outcome: a.outcome,
        includedInBriefing: true,
      })),
      scheduledBy: [],
    }) as OpenQuestion;

  test("an open question pins its raiser's body only while the raiser is not superseded; a superseded raiser or addresser is condensed", () => {
    const raiser = observation("Coupon reuse is refused", "inconclusive", [
      COUPON,
    ]);
    const addresser = observation("Coupon reuse is refused", "inconclusive", [
      COUPON,
    ]);
    const latest = observation("Coupon reuse is refused", "negative", [COUPON]);
    const live = observation("Totals are server-side", "positive", [CART]);
    const briefed = briefedObservations({
      observations: [raiser, addresser, latest, live],
      intents: [],
      openQuestions: [question(raiser, [addresser]), question(live)],
      sinceLastRound: new Set(),
    });
    const reasons = new Map(
      briefed.map((b) => [b.observationId, b.recordBecause]),
    );
    // Superseded by `latest`: the question still lists them, but their bodies are condensed.
    expect(reasons.get(raiser.observationId)).toEqual([]);
    expect(reasons.get(addresser.observationId)).toEqual([]);
    // Not superseded: an open question still pins its raiser's body.
    expect(reasons.get(live.observationId)).toContain("open_work");
  });
});

describe("a settled intent's older observations condense (G2 fix 1, the operator, 2026-11-21)", () => {
  const intent = (
    intentId: string,
    status: GoalBriefingIntent["status"],
    anchoredTo: readonly string[] = [],
  ): GoalBriefingIntent => ({
    intentId,
    question: `${intentId}?`,
    status,
    anchoredTo: [...anchoredTo],
    addressesDimension: null,
  });
  const question = (raiser: Observation): OpenQuestion =>
    ({
      address: `${raiser.observationId}#0`,
      dimension: "the same as an admin",
      raisedBy: {
        observationId: raiser.observationId,
        sequence: raiser.sequence,
        outcome: raiser.outcome,
        includedInBriefing: true,
      },
      status: "uninvestigated",
      addressedBy: [],
      scheduledBy: [],
    }) as OpenQuestion;
  const reasonsOf = (input: Parameters<typeof briefedObservations>[0]) =>
    new Map(
      briefedObservations(input).map((b) => [b.observationId, b.recordBecause]),
    );

  test.each([
    "completed_negative",
    "completed_positive",
    "completed_inconclusive",
    "closed_by_planner",
    "rejected",
  ] as const)(
    "under a %s intent, before the previous round: negative and inconclusive condense, positive keeps its body",
    (status) => {
      const negative = observation("Claim one", "negative", [CART], {
        intentId: "done",
      });
      const unsure = observation("Claim two", "inconclusive", [COUPON], {
        intentId: "done",
      });
      const positive = observation("Claim three", "positive", [CART], {
        intentId: "done",
      });
      const briefed = briefedObservations({
        observations: [negative, unsure, positive],
        intents: [intent("done", status)],
        openQuestions: [],
        sinceLastRound: new Set(),
      });
      expect(briefed.map((b) => b.recordBecause)).toEqual([[], [], ["latest"]]);
      expect(briefed.every((b) => b.intentSettled)).toBe(true);
    },
  );

  test.each(["proposed", "open", "claimed"] as const)(
    "under a %s intent nothing condenses for being settled",
    (status) => {
      const negative = observation("Claim one", "negative", [CART], {
        intentId: "live",
      });
      const briefed = briefedObservations({
        observations: [negative],
        intents: [intent("live", status)],
        openQuestions: [],
        sinceLastRound: new Set(),
      });
      expect(briefed[0]?.recordBecause).toEqual(["latest"]);
      expect(briefed[0]?.intentSettled).toBe(false);
    },
  );

  test("recorded since the previous round, it keeps its body", () => {
    const negative = observation("Claim one", "negative", [CART], {
      intentId: "done",
    });
    const reasons = reasonsOf({
      observations: [negative],
      intents: [intent("done", "completed_negative")],
      openQuestions: [],
      sinceLastRound: new Set([negative.observationId]),
    });
    expect(reasons.get(negative.observationId)).toEqual([
      "since_last_round",
      "latest",
    ]);
  });

  test("open work still pins it: a live intent's anchor, or an open question a live intent addresses", () => {
    const anchored = observation("Claim one", "negative", [CART], {
      intentId: "done",
    });
    const raiser = observation("Claim two", "inconclusive", [COUPON], {
      intentId: "done",
    });
    const asked = question(raiser);
    const reasons = reasonsOf({
      observations: [anchored, raiser],
      intents: [
        intent("done", "completed_negative"),
        intent("next", "open", [anchored.observationId]),
        { ...intent("then", "open"), addressesDimension: asked.address },
      ],
      openQuestions: [asked],
      sinceLastRound: new Set(),
    });
    expect(reasons.get(anchored.observationId)).toEqual(["open_work"]);
    expect(reasons.get(raiser.observationId)).toEqual(["open_work"]);
  });

  test("an open question pins a settled intent's older non-positive raiser only while a live intent addresses it (variant c, the operator, 2026-11-21)", () => {
    const raiser = observation("Claim one", "negative", [CART], {
      intentId: "done",
    });
    const positiveRaiser = observation("Claim two", "positive", [COUPON], {
      intentId: "done",
    });
    const asked = question(raiser);
    const base = {
      observations: [raiser, positiveRaiser],
      openQuestions: [asked, question(positiveRaiser)],
      sinceLastRound: new Set<string>(),
    };
    // No live intent addresses the question: the raiser condenses; the question stays listed.
    const idle = reasonsOf({
      ...base,
      intents: [intent("done", "completed_negative")],
    });
    expect(idle.get(raiser.observationId)).toEqual([]);
    // A positive raiser always keeps its body.
    expect(idle.get(positiveRaiser.observationId)?.length).toBeGreaterThan(0);
    // A live intent addresses it: the raiser is pinned as open work again.
    const addressed = reasonsOf({
      ...base,
      intents: [
        intent("done", "completed_negative"),
        { ...intent("next", "open"), addressesDimension: asked.address },
      ],
    });
    expect(addressed.get(raiser.observationId)).toContain("open_work");
    // Recorded since the previous round: still in full.
    const fresh = reasonsOf({
      ...base,
      sinceLastRound: new Set([raiser.observationId]),
      intents: [intent("done", "completed_negative")],
    });
    expect(fresh.get(raiser.observationId)?.length).toBeGreaterThan(0);
  });

  test("a finished intent that once addressed the question does not keep its raiser in full: the question came back open (variant c, G2 fix 2, V06)", () => {
    const raiser = observation("Claim one", "negative", [CART], {
      intentId: "done",
    });
    const asked = question(raiser);
    const reasons = reasonsOf({
      observations: [raiser],
      intents: [
        intent("done", "completed_negative"),
        ...(
          [
            "completed_inconclusive",
            "completed_negative",
            "completed_positive",
            "closed_by_planner",
            "rejected",
          ] as const
        ).map((status) => ({
          ...intent(`tried-${status}`, status),
          addressesDimension: asked.address,
        })),
      ],
      openQuestions: [asked],
      sinceLastRound: new Set(),
    });
    expect(reasons.get(raiser.observationId)).toEqual([]);
  });

  test("when a settled raiser condenses, the question's settled, older, non-positive addressers condense with it; a live intent addressing it pins them all again (variant c, G2 fix 2, V07)", () => {
    const raiser = observation("Claim one", "negative", [CART], {
      intentId: "done",
    });
    const addresser = observation("Claim two", "inconclusive", [COUPON], {
      intentId: "tried",
    });
    const asked: OpenQuestion = {
      ...question(raiser),
      status: "addressedInconclusive",
      addressedBy: [
        {
          observationId: addresser.observationId,
          sequence: addresser.sequence,
          outcome: addresser.outcome,
          includedInBriefing: true,
        },
      ],
    } as OpenQuestion;
    const base = {
      observations: [raiser, addresser],
      openQuestions: [asked],
      sinceLastRound: new Set<string>(),
    };
    const idle = reasonsOf({
      ...base,
      intents: [
        intent("done", "completed_negative"),
        intent("tried", "completed_inconclusive"),
      ],
    });
    expect(idle.get(raiser.observationId)).toEqual([]);
    expect(idle.get(addresser.observationId)).toEqual([]);
    const addressed = reasonsOf({
      ...base,
      intents: [
        intent("done", "completed_negative"),
        intent("tried", "completed_inconclusive"),
        { ...intent("next", "open"), addressesDimension: asked.address },
      ],
    });
    expect(addressed.get(raiser.observationId)).toEqual(["open_work"]);
    expect(addressed.get(addresser.observationId)).toEqual(["open_work"]);
  });

  test("a settled intent's anchors are not open work (R07)", () => {
    const anchored = observation("Claim one", "inconclusive", [CART], {
      intentId: "live",
    });
    const later = observation("Claim one", "negative", [CART], {
      intentId: "live",
    });
    const reasons = reasonsOf({
      observations: [anchored, later],
      intents: [
        intent("live", "open"),
        intent("closed", "closed_by_planner", [anchored.observationId]),
        intent("won", "completed_positive", [anchored.observationId]),
      ],
      openQuestions: [],
      sinceLastRound: new Set(),
    });
    // Superseded by `later`, and only settled intents anchor to it: condensed.
    expect(reasons.get(anchored.observationId)).toEqual([]);
  });

  test("an unlinked one under a settled intent condenses; under a live intent it stays", () => {
    const settled = observation("Claim one", "negative", [], {
      intentId: "done",
    });
    const live = observation("Claim two", "negative", [], { intentId: "live" });
    const reasons = reasonsOf({
      observations: [settled, live],
      intents: [intent("done", "rejected"), intent("live", "claimed")],
      openQuestions: [],
      sinceLastRound: new Set(),
    });
    expect(reasons.get(settled.observationId)).toEqual([]);
    expect(reasons.get(live.observationId)).toEqual(["unlinked"]);
  });
});
