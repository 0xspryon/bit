/**
 * `notRunnableBecause`'s sentence for an intent under a paused goal, and the words a goal's
 * wind-down is said in (slice 6d, bug-forge B): the goal's line and an attempt's two words.
 */
import { describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

import {
  ageText,
  attemptStateLabel,
  clockLeft,
  hasUnknownOutcome,
  notRunnableBecause,
  resumeWorkerIndex,
  windDownLine,
} from "../src/lib/goalFormat";

const open = { status: "open", claimedByAttemptId: null } as const;

describe("notRunnableBecause on a paused goal", () => {
  // Run is offered only on a running goal, so a goal that has never started has no
  // sentence of its own here (bug-forge B, phase A review 2: the argument was unreachable).
  test("a paused goal says resume it", () => {
    expect(notRunnableBecause(open, "paused")).toBe(
      "This goal is paused, and nothing new runs under it until it is resumed.",
    );
  });

  test("a running goal's open intent can run", () => {
    expect(notRunnableBecause(open, "running")).toBeNull();
  });
});

describe("a goal's wind-down in words (slice 6d)", () => {
  test("the goal's line: what it is doing, how many agents, how long at the latest", () => {
    const at = 1_000_000;
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 2, deadlineAt: at + 252_000 },
        at,
      ),
    ).toBe("Pausing · 2 agents winding down · 4:12 left");
    expect(
      windDownLine(
        { why: "ended", startedAt: at, agents: 1, deadlineAt: at + 5_000 },
        at,
      ),
    ).toBe("Ending · 1 agent winding down · 0:05 left");
    expect(
      windDownLine(
        { why: "completed", startedAt: at, agents: 0, deadlineAt: at },
        at,
      ),
    ).toBe("Completing · winding down");
    expect(clockLeft(at, at + 10_000)).toBe("0:00");
    // Resumed inside the window (bug-forge B fix 1, L3): not "Pausing" any more.
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 2, deadlineAt: at + 44_000 },
        at,
        "running",
      ),
    ).toBe("Resumed · 2 agents still winding down · 0:44 left");
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 0, deadlineAt: at },
        at,
        "running",
      ),
    ).toBe("Resumed · still winding down");
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 1, deadlineAt: at + 5_000 },
        at,
        "paused",
      ),
    ).toBe("Pausing · 1 agent winding down · 0:05 left");
  });

  const attempt = (
    over: Partial<IntentView["attemptList"][number]>,
  ): IntentView["attemptList"][number] =>
    ({
      status: "interrupted",
      startRefusal: null,
      stop: null,
      result: null,
      windDown: null,
      ...over,
    }) as IntentView["attemptList"][number];

  const wind = {
    why: "paused" as const,
    at: 1,
    message: "wrap up",
    forceStoppedAt: null,
    uncertainCall: null,
  };

  test("an attempt's two words: winding down while it runs, then why — or that it was force-stopped", () => {
    expect(attemptStateLabel(attempt({ status: "running" }))).toBe("Running");
    expect(
      attemptStateLabel(attempt({ status: "running", windDown: wind })),
    ).toBe("Winding down");
    expect(attemptStateLabel(attempt({ windDown: wind }))).toBe("Goal paused");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, why: "ended" } })),
    ).toBe("Goal ended");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, why: "completed" } })),
    ).toBe("Goal completed");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, forceStoppedAt: 2 } })),
    ).toBe("Force-stopped");
    // The operator's own Stop during it is theirs.
    expect(
      attemptStateLabel(
        attempt({ windDown: wind, stop: { reason: null, at: 2 } }),
      ),
    ).toBe("Stopped by you");
  });

  test("a wind-down the server's stop cut off is never a two-word reason it was given (bug-forge B fix 1, M1)", () => {
    // Nobody can say how it ended: Outcome unknown beats the wind-down.
    expect(
      attemptStateLabel(
        attempt({
          status: "uncertain",
          windDown: { ...wind, end: "server_stopped" },
        }),
      ),
    ).toBe("Outcome unknown");
    expect(
      attemptStateLabel(attempt({ status: "uncertain", windDown: wind })),
    ).toBe("Outcome unknown");
    // A shutdown settled it interrupted: said as the server's stop.
    expect(
      attemptStateLabel(
        attempt({ windDown: { ...wind, end: "server_stopped" } }),
      ),
    ).toBe("Server stopped");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, end: "lost" } })),
    ).toBe("Session lost");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, end: "answered" } })),
    ).toBe("Goal paused");
  });
});

describe("where a resume starts after a wind-down (slice 6d)", () => {
  const intent = { chain: [{}, {}] } as unknown as IntentView;
  test("a wound-down attempt keeps its place: its own worker carries on; a finished one hands on", () => {
    const wound = {
      chainIndex: 0,
      stop: null,
      windDown: {
        why: "paused" as const,
        at: 1,
        message: "",
        forceStoppedAt: null,
        uncertainCall: null,
      },
    } as unknown as IntentView["attemptList"][number];
    expect(resumeWorkerIndex(intent, wound)).toBe(0);
    expect(
      resumeWorkerIndex(intent, {
        ...wound,
        windDown: null,
      } as IntentView["attemptList"][number]),
    ).toBe(1);
  });
});

/** Review 2's survivor W11 (bug-forge C1 fix 2, L3): the server's `unknownOutcomes` rule. */
describe("hasUnknownOutcome", () => {
  const withLast = (
    status: IntentView["status"],
    last: "uncertain" | "succeeded",
  ): IntentView =>
    ({
      status,
      attemptList: [{ status: "succeeded" }, { status: last }],
    }) as unknown as IntentView;

  test("an open or claimed intent whose newest attempt is uncertain", () => {
    expect(hasUnknownOutcome(withLast("open", "uncertain"))).toBe(true);
    expect(hasUnknownOutcome(withLast("claimed", "uncertain"))).toBe(true);
  });

  test("not a finished intent, nor one whose newest attempt settled", () => {
    expect(hasUnknownOutcome(withLast("completed_negative", "uncertain"))).toBe(
      false,
    );
    expect(hasUnknownOutcome(withLast("open", "succeeded"))).toBe(false);
  });
});

describe("ageText (bug-forge C2: A8's Updated column and A9 H3's rounds)", () => {
  const NOW = 1_800_000_000_000;
  test("now, minutes, hours, then the date", () => {
    expect(ageText(NOW - 20_000, NOW)).toBe("now");
    expect(ageText(NOW - 4 * 60_000, NOW)).toBe("4 min");
    expect(ageText(NOW - 2 * 3_600_000, NOW)).toBe("2 h");
    expect(ageText(NOW - 3 * 86_400_000, NOW)).toMatch(/\d/);
    expect(ageText(NOW - 3 * 86_400_000, NOW)).not.toContain("h");
  });
});
