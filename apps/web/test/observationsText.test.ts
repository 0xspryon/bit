/**
 * The Observations page's words (A17, round obev): the contested warning and a row's
 * triage line.
 */
import { describe, expect, test } from "bun:test";

import {
  contestedLine,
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
