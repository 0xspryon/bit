/**
 * What record_observation tells a worker about the requests a triager reads (Follow-ups I,
 * ST5b F1): each session the claim depends on is tied by a cited identity request
 * (Follow-ups M), since the triager ties each session to its account from what is cited alone.
 */
import { describe, expect, test } from "bun:test";

import { ObservationActor } from "@bit/contracts";

import { RECORD_OBSERVATION_DESCRIPTION } from "./tools";

describe("record_observation's requests", () => {
  test("asks for an identity request per session the claim depends on, marked identifies, checked by the worker, and says a login ties no session (Follow-ups M, item 1)", () => {
    expect(RECORD_OBSERVATION_DESCRIPTION).toContain(
      [
        "Cite as well, for each session the claim depends on, its identity request: one",
        "request to the app's endpoint that names the signed-in account (such as /api/me or",
        "the profile page), sent with that session, whose answer you checked names the account",
        "you think — if it names another, you mixed up your sessions; fix that first. Mark it",
        "with identifies set to the actor's id from your cases.",
      ].join("\n"),
    );
    expect(RECORD_OBSERVATION_DESCRIPTION).toContain(
      "A login ties no session.",
    );
    expect(RECORD_OBSERVATION_DESCRIPTION).toContain(
      "inconclusive_reason no_identity_endpoint",
    );
    expect(RECORD_OBSERVATION_DESCRIPTION).not.toContain(
      "the login that issued it",
    );
  });
});

describe("no text tells a worker to withhold an engagement credential (Follow-ups M, item 3)", () => {
  test("record_observation and the actor's account field ask nothing withheld: session values may be quoted in full", () => {
    expect(RECORD_OBSERVATION_DESCRIPTION).not.toMatch(
      /never put a password|never a credential/i,
    );
    const account = JSON.stringify(ObservationActor.fields.account.ast);
    expect(account).toContain("Account this actor acted as");
    expect(account).not.toMatch(/never a credential/i);
  });
});
