import { describe, expect, test } from "bun:test";

import { markerResultLine } from "../src/lib/findingsText";

describe("a marker's result line", () => {
  test("the result's words, then the worker's note", () => {
    expect(markerResultLine("observed", "req 5012")).toBe("Observed: req 5012");
    expect(markerResultLine("not_observed", null)).toBe("Not observed");
    expect(markerResultLine(null, null)).toBe("No result reported");
  });

  test("a note that already opens with the result's words is not prefixed twice", () => {
    // Live, a Pi GLM-5.3 worker wrote every note as "Observed: …" (F6a).
    expect(
      markerResultLine("observed", "Observed: GET /api/notes/999 answered 404"),
    ).toBe("Observed: GET /api/notes/999 answered 404");
    expect(markerResultLine("not_observed", "not observed: no 404")).toBe(
      "not observed: no 404",
    );
    // Only the result's own words count: "Observed" is not a prefix of "Not observed".
    expect(markerResultLine("not_observed", "Observed a 200")).toBe(
      "Not observed: Observed a 200",
    );
  });
});
