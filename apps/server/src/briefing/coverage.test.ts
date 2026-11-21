/**
 * `coverage.ts`'s rules on their own (goal port G2): what counts as the same claim, the
 * asset rule of superseding, the conclusive/inconclusive exception, id-like path segments,
 * and flows.
 */
import { describe, expect, test } from "bun:test";

import type {
  Observation,
  ObservationAssetLink,
  OpenQuestion,
} from "@bit/contracts";

import {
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

let sequence = 0;
const observation = (
  claim: string,
  outcome: Observation["outcome"],
  assets: readonly ObservationAssetLink[],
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
      intentId: "i",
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
        actors: [],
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
