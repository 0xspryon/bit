/**
 * `coverage.ts`'s rules on their own (goal port G2): what counts as the same claim, the
 * asset rule of superseding, the conclusive/inconclusive exception, and flows and coverage
 * as the surface tree names them (surface tree ST1).
 */
import { describe, expect, test } from "bun:test";

import type {
  GoalBriefingIntent,
  Observation,
  ObservationActor,
  ObservationAssetLink,
} from "@bit/contracts";

import {
  actorRoles,
  actorsText,
  briefedObservations,
  coverageIndex,
  flowOf,
  normalisedClaim,
  oneLineClaim,
  supersededBy,
} from "./coverage";
import {
  surfaceLinkKey,
  type SurfaceLinks,
  type SurfacePlacement,
} from "../persistence/surfaceStore";

/** A surface lookup as the store would answer it: where assets hang, what was declared. */
const surfaceOf = (
  assets: Record<
    string,
    Omit<SurfacePlacement, "nodeId"> & { nodeId?: string }
  >,
  operations: readonly (readonly [
    observationId: string,
    assetId: string,
    declared: readonly string[],
  ])[] = [],
): SurfaceLinks => ({
  assets: new Map(
    Object.entries(assets).map(([assetId, placed]) => [
      assetId,
      {
        nodeId:
          placed.nodeId ?? `node ${placed.method ?? ""} ${placed.location}`,
        method: placed.method,
        location: placed.location,
      },
    ]),
  ),
  operations: new Map(
    operations.map(([observationId, assetId, declared]) => [
      surfaceLinkKey(observationId, assetId, "tested"),
      declared,
    ]),
  ),
});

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
    readonly resultLine?: string | null;
  } = {},
): Observation => {
  sequence += 1;
  return {
    _tag: "caseBased",
    observationId: `obs_${String(sequence)}`,
    sequence,
    testedClaim: claim,
    outcome,
    resultLine: options.resultLine ?? null,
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

  test("the cut counts code points and never splits an emoji; a caller can allow more (thin briefing D review)", () => {
    // 199 emoji and a space and a word: 201 code points, 402 UTF-16 units.
    const emoji = `${"😀".repeat(199)} end`;
    const cut = oneLineClaim(emoji);
    expect(cut).toBe(`${"😀".repeat(199)}…`);
    // No lone surrogate left by the cut.
    expect(cut).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    // Exactly 200 code points stays whole.
    expect(oneLineClaim("😀".repeat(200))).toBe("😀".repeat(200));
    const long = `${"word ".repeat(60)}end`;
    expect(oneLineClaim(long, 1000)).toBe(long);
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
      sinceLastRound: new Set(),
    });
    expect(briefed.map((b) => b.supersededBy)).toEqual([null, null]);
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

describe("flows, as the surface tree names their steps (surface tree ST1)", () => {
  const ORDER_7 = link("a-o", "GET http://shop.test:80/orders/7");

  test("a flow is the assets in the order sent, each named by its node — the tree's template, not an inference here — and the host only when it crosses hosts", () => {
    const flow = observation("Flow", "positive", [LOGIN_USED, CART, ORDER_7]);
    const surface = surfaceOf({
      "a-login": { method: "POST", location: "/login" },
      "a-cart": { method: "POST", location: "/cart" },
      "a-o": { method: "GET", location: "/orders/{id}" },
    });
    expect(flowOf(flow, surface)).toEqual([
      "POST /login",
      "POST /cart",
      "GET /orders/{id}",
    ]);
    const crossing = observation("Flow", "positive", [
      LOGIN_USED,
      link("a-sso", "POST http://sso.test:443/token"),
    ]);
    expect(flowOf(crossing, surface)).toEqual([
      "POST shop.test:80/login",
      "POST sso.test:443/token",
    ]);
  });

  test("nothing is inferred here: an asset the tree does not place reads as its raw path, and one the operator split out of a template reads as the literal the tree gives", () => {
    const flow = observation("Flow", "positive", [LOGIN_USED, ORDER_7]);
    // No tree at all: the raw path, never `{id}`.
    expect(flowOf(flow)).toEqual(["POST /login", "GET /orders/7"]);
    // The operator named the template: the name shows.
    expect(
      flowOf(
        flow,
        surfaceOf({ "a-o": { method: "GET", location: "/orders/{order}" } }),
      ),
    ).toEqual(["POST /login", "GET /orders/{order}"]);
  });

  test("two assets under one template are one step; a link that declared operations is one step per operation; an asset on a gRPC method is named by it", () => {
    const two = observation("Flow", "positive", [
      link("a-1", "GET http://shop.test:80/orders/1"),
      link("a-2", "GET http://shop.test:80/orders/2"),
    ]);
    const template = { method: "GET", location: "/orders/{id}" };
    expect(
      flowOf(two, surfaceOf({ "a-1": template, "a-2": template })),
    ).toEqual(["GET /orders/{id}"]);
    const graphql = observation("Flow", "positive", [
      LOGIN_USED,
      link("a-gql", "POST http://shop.test:80/graphql"),
    ]);
    expect(
      flowOf(
        graphql,
        surfaceOf({ "a-gql": { method: "POST", location: "/graphql" } }, [
          [
            graphql.observationId,
            "a-gql",
            ["graphql:Query.orders", "graphql:Mutation.refundOrder"],
          ],
        ]),
      ),
    ).toEqual([
      "POST /login",
      "POST /graphql graphql:Query.orders",
      "POST /graphql graphql:Mutation.refundOrder",
    ]);
    const grpc = observation("Flow", "positive", [
      link("a-grpc", "POST http://shop.test:80/acme.v1.Orders/Get"),
      link("a-sso", "POST http://sso.test:443/token", "used"),
    ]);
    const placed = surfaceOf({
      "a-grpc": { method: null, location: "grpc:/acme.v1.Orders/Get" },
    });
    expect(flowOf(grpc, placed)).toEqual([
      "shop.test:80 grpc:/acme.v1.Orders/Get",
      "POST sso.test:443/token",
    ]);
  });
});

describe("each observation's line (thin briefing 2)", () => {
  const intent = (
    intentId: string,
    status: GoalBriefingIntent["status"],
  ): GoalBriefingIntent => ({
    intentId,
    question: "q",
    status,
    anchoredTo: [],
    addressesDimension: null,
  });

  test("it carries the worker's result line or null, whether it is new since the previous round, and whether its intent is settled", () => {
    const old = observation("Coupon reuse is refused", "negative", [COUPON], {
      intentId: "done",
    });
    const recent = observation("Totals are server-side", "positive", [CART], {
      intentId: "live",
      resultLine: "The total was recomputed after each change.",
    });
    const briefed = briefedObservations({
      observations: [recent, old],
      intents: [intent("done", "completed_negative"), intent("live", "open")],
      sinceLastRound: new Set([recent.observationId]),
    });
    expect(
      briefed.map((b) => [
        b.observationId,
        b.resultLine,
        b.isNew,
        b.intentSettled,
      ]),
    ).toEqual([
      [old.observationId, null, false, true],
      [
        recent.observationId,
        "The total was recomputed after each change.",
        true,
        false,
      ],
    ]);
  });
});

describe("coverage by asset (thin briefing 2)", () => {
  test("only tested links are listed: an asset an observation only used has no entry, and an observation is listed once per asset", () => {
    const first = observation("Coupon reuse is refused", "negative", [
      LOGIN_USED,
      COUPON,
    ]);
    const second = observation("Coupon reuse is refused", "positive", [
      COUPON,
      LOGIN_USED,
    ]);
    const tree = coverageIndex([first, second]);
    expect(tree.map((host) => host.host)).toEqual(["shop.test:80"]);
    expect(tree[0]?.endpoints.map((endpoint) => endpoint.label)).toEqual([
      "POST /cart/coupon",
    ]);
    expect(
      tree[0]?.endpoints[0]?.lines.map((line) => line.observationId),
    ).toEqual([first.observationId, second.observationId]);
    // Only used: no tree at all.
    expect(coverageIndex([observation("x", "positive", [LOGIN_USED])])).toEqual(
      [],
    );
  });

  test("endpoints group by the node the surface tree hangs them on: one `{id}` entry for two ids of one template, a literal the operator split out apart, and no grouping without the tree", () => {
    const one = link("a-1", "GET http://shop.test:80/orders/1");
    const two = link("a-2", "GET http://shop.test:80/orders/2");
    const year = link("a-2024", "GET http://shop.test:80/orders/2024");
    const first = observation("Orders are private", "negative", [one, two]);
    const second = observation("The yearly report is public", "positive", [
      year,
    ]);
    const template = { method: "GET", location: "/orders/{id}" };
    const grouped = coverageIndex(
      [first, second],
      surfaceOf({
        "a-1": template,
        "a-2": template,
        // Split out by the operator: its own node, though it reads as a number.
        "a-2024": { method: "GET", location: "/orders/2024" },
      }),
    );
    expect(
      grouped[0]?.endpoints.map((endpoint) => [
        endpoint.label,
        endpoint.members.map((member) => member.path),
        endpoint.lines.map((line) => line.members),
      ]),
    ).toEqual([
      [
        "GET /orders/{id}",
        ["/orders/1", "/orders/2"],
        [["/orders/1", "/orders/2"]],
      ],
      ["GET /orders/2024", ["/orders/2024"], [[]]],
    ]);
    // Without the tree nothing is inferred: three assets, three entries.
    expect(
      coverageIndex([first, second])[0]?.endpoints.map(
        (endpoint) => endpoint.label,
      ),
    ).toEqual(["GET /orders/1", "GET /orders/2", "GET /orders/2024"]);
  });

  test("an observation that declared operations on an endpoint is listed under each operation, not on the endpoint's own line; one that declared none stays on it", () => {
    const gql = link("a-gql", "POST http://shop.test:80/graphql");
    const both = observation("Refunds need the owner", "positive", [gql]);
    const plain = observation("Introspection is off", "negative", [gql]);
    const tree = coverageIndex(
      [both, plain],
      surfaceOf({ "a-gql": { method: "POST", location: "/graphql" } }, [
        [
          both.observationId,
          "a-gql",
          ["graphql:Query.orders", "graphql:Mutation.refundOrder"],
        ],
      ]),
    );
    const endpoint = tree[0]?.endpoints[0];
    expect(endpoint?.label).toBe("POST /graphql");
    expect(endpoint?.lines.map((line) => line.observationId)).toEqual([
      plain.observationId,
    ]);
    expect(
      endpoint?.operations?.map((operation) => [
        operation.label,
        operation.lines.map((line) => line.observationId),
      ]),
    ).toEqual([
      ["graphql:Mutation.refundOrder", [both.observationId]],
      ["graphql:Query.orders", [both.observationId]],
    ]);
    // No operation declared anywhere: the key is absent, as before the tree.
    expect(
      "operations" in
        (coverageIndex([plain], surfaceOf({}))[0]?.endpoints[0] ?? {}),
    ).toBe(false);
  });

  test("an asset on a gRPC method has one name: its coverage heading is the method, as a flow names it, whether one asset hangs on it or two (ST1 review 1, N7)", () => {
    const get = link("a-get", "POST http://shop.test:80/acme.v1.Orders/Get");
    const web = link(
      "a-web",
      "POST http://shop.test:80/grpc-web/acme.v1.Orders/Get",
    );
    const cancel = link(
      "a-cancel",
      "POST http://shop.test:80/acme.v1.Orders/Cancel",
    );
    const method = (name: string) => ({
      method: null,
      location: `grpc:/acme.v1.Orders/${name}`,
    });
    const placed = surfaceOf({
      "a-get": method("Get"),
      "a-web": method("Get"),
      "a-cancel": method("Cancel"),
    });
    const read = observation("Orders are private", "negative", [get, web]);
    const cancelled = observation("Cancel needs the owner", "positive", [
      cancel,
    ]);
    expect(
      coverageIndex([read, cancelled], placed)[0]?.endpoints.map((endpoint) => [
        endpoint.label,
        endpoint.members.map((member) => member.path),
      ]),
    ).toEqual([
      // One asset: not `POST /acme.v1.Orders/Cancel`.
      ["grpc:/acme.v1.Orders/Cancel", ["/acme.v1.Orders/Cancel"]],
      [
        "grpc:/acme.v1.Orders/Get",
        ["/acme.v1.Orders/Get", "/grpc-web/acme.v1.Orders/Get"],
      ],
    ]);
    // The same name a flow gives the step.
    expect(flowOf(cancelled, placed)).toEqual(["grpc:/acme.v1.Orders/Cancel"]);
  });
});
