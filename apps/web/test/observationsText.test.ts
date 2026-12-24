/**
 * The Observations page's words (A17, round obev): the contested warning and a row's
 * triage line; and the words an observation's own page adds (A19, round obspage).
 */
import { describe, expect, test } from "bun:test";

import {
  actorsOf,
  callText,
  contestedLine,
  plainRequestId,
  requestLabel,
  triageLine,
} from "../src/lib/observationsText";

describe("contestedLine", () => {
  test("a numeric proxy id reads with a #, as review 2 writes it", () => {
    expect(
      contestedLine({
        decidedBy: "operator",
        requestIds: ["344"],
        reason: null,
      }),
    ).toBe("Contested: you dismissed the result over #344.");
  });

  test("an id a worker named itself is shown as written", () => {
    expect(
      contestedLine({
        decidedBy: "triager",
        requestIds: ["curl-2", "17"],
        reason: "sent with alice's bearer",
      }),
    ).toBe("Contested: the triager dismissed the result over curl-2, #17.");
  });

  test("with no id matched it names the request in words", () => {
    expect(
      contestedLine({ decidedBy: null, requestIds: [], reason: null }),
    ).toBe(
      "Contested: the triager dismissed the result over a request it cites.",
    );
  });
});

describe("triageLine", () => {
  test("a dismissed positive carries who dismissed it and why", () => {
    expect(
      triageLine({
        triageId: "tri_1",
        status: "dismissed",
        cause: null,
        decidedBy: "operator",
        reason: "curl-6 was alice's",
      }),
    ).toBe("dismissed by you · curl-6 was alice's");
  });
});

describe("requestLabel", () => {
  test("a proxy id takes a #, a worker's own id does not", () => {
    expect(requestLabel("344")).toBe("#344");
    expect(requestLabel("curl-2")).toBe("curl-2");
  });
});

describe("an observation's own page (A19)", () => {
  test("a request's id has no #, whichever way the worker wrote it; a worker's own id is left alone", () => {
    expect(["#344", "344", "curl-2", "#curl"].map(plainRequestId)).toEqual([
      "344",
      "344",
      "curl-2",
      "#curl",
    ]);
    expect(
      contestedLine(
        { decidedBy: "operator", requestIds: ["344"], reason: null },
        plainRequestId,
      ),
    ).toBe("Contested: you dismissed the result over 344.");
  });

  test("an actor is listed once, and again when a later case gives the id another role", () => {
    const bob = {
      id: "bob",
      account: "bob@shop.test",
      role: "member",
      clientIdentity: "browser B",
    };
    expect(
      actorsOf([
        { actors: [bob] },
        { actors: [bob] },
        { actors: [{ ...bob, role: "organiser" }] },
      ]).map((actor) => `${actor.id} ${actor.role ?? ""}`),
    ).toEqual(["bob member", "bob organiser"]);
  });

  test("a method the worker also wrote in the endpoint is said once", () => {
    expect(callText({ method: "GET", endpoint: "GET /api/me" })).toBe(
      "GET /api/me",
    );
    expect(callText({ method: "GET", endpoint: "/api/me" })).toBe(
      "GET /api/me",
    );
  });
});
