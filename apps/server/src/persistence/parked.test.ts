import { describe, expect, test } from "bun:test";

import { isParkedNow, parkedStopRefusal } from "./parked";

const attempt = (
  over: Partial<{
    id: string;
    parked_at: number | null;
    status: string;
    stopped_at: number | null;
    stopped_by: string | null;
  }> = {},
) => ({
  id: "att-1",
  parked_at: 5 as number | null,
  status: "succeeded",
  stopped_at: null as number | null,
  stopped_by: null as string | null,
  ...over,
});

const claimedBy = (attemptId: string | null, status = "claimed") => ({
  status,
  claimedByAttemptId: attemptId,
});

describe("parked now, said once (F6c fix 1, n5)", () => {
  test("an attempt is parked now while it was parked, has settled and still holds its intent's claim — whatever status it settled with", () => {
    for (const status of ["succeeded", "failed", "interrupted", "uncertain"])
      expect(isParkedNow(attempt({ status }), claimedBy("att-1"))).toBe(true);
    // Never parked: the column is what says it happened.
    expect(isParkedNow(attempt({ parked_at: null }), claimedBy("att-1"))).toBe(
      false,
    );
    // Still running: its turn has not ended.
    expect(
      isParkedNow(attempt({ status: "running" }), claimedBy("att-1")),
    ).toBe(false);
    // The wake handed the claim to the continuing attempt: `parked_at` stays, the park
    // is over.
    expect(isParkedNow(attempt(), claimedBy("att-2"))).toBe(false);
    // A Stop or the goal's end released the claim.
    expect(isParkedNow(attempt(), claimedBy(null, "open"))).toBe(false);
    expect(isParkedNow(attempt(), claimedBy("att-1", "open"))).toBe(false);
  });
});

describe("Stop worker… on an attempt that was parked and cannot be stopped as one (F6c fix 1, n3)", () => {
  test("an attempt that was never parked, or still runs, gets no parked words: the running-attempt refusal stands", () => {
    expect(
      parkedStopRefusal(attempt({ parked_at: null }), claimedBy(null, "open")),
    ).toBeUndefined();
    expect(
      parkedStopRefusal(attempt({ status: "running" }), claimedBy("att-1")),
    ).toBeUndefined();
  });

  test("stopped already: by the operator it says 'by you'; a stop of another's does not", () => {
    const own = parkedStopRefusal(
      attempt({ stopped_at: 9, stopped_by: "operator" }),
      claimedBy(null, "open"),
    );
    expect(own).toBe(
      "This parked worker was already stopped by you: its stop is recorded, and its intent was handed back. Nothing more was stopped, and your reason was not recorded.",
    );
    const other = parkedStopRefusal(
      attempt({ stopped_at: 9, stopped_by: "planner" }),
      claimedBy(null, "open"),
    );
    expect(other).toBe(
      "This parked worker was already stopped: its stop is recorded, and its intent was handed back. Nothing more was stopped, and your reason was not recorded.",
    );
    for (const said of [own, other]) {
      expect(said).not.toContain("running");
      expect(said).not.toContain("bit's server");
    }
  });

  test("still parked, so the stop itself failed: it says so, and to try again", () => {
    expect(parkedStopRefusal(attempt(), claimedBy("att-1"))).toBe(
      "This worker is parked, and bit could not record its stop just now. Nothing was stopped: try again, and look at the server's log if it fails again.",
    );
  });

  test("parked no more — woken meanwhile, or its claim let go: it names the attempt and points at the worker that runs now", () => {
    for (const intent of [claimedBy("att-2"), claimedBy(null, "open")])
      expect(parkedStopRefusal(attempt(), intent)).toBe(
        "This worker is no longer parked: bit woke its session meanwhile, or its intent was handed on. Nothing was stopped under att-1. If a worker of the intent runs now, stop that one.",
      );
  });
});
