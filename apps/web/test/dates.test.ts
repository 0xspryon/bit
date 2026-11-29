/**
 * The app's one date form (bug-forge C2 fix 1, build 3): "today 09:24", "yesterday 18:02",
 * then a short date, with the full date on hover. Every formatter that names a day goes
 * through it, so these cases are asked of each.
 */
import { describe, expect, test } from "bun:test";

import { clockText, dayText, fullDateText } from "../src/lib/dates";
import { ageText, sessionWhen, whenText } from "../src/lib/goalFormat";
import { lastActivityLabel } from "../src/lib/agentSessions";
import { sessionWhen as importerSessionWhen } from "../src/lib/conversationChat";

/** Noon on 29 Nov 2026, local time: the day these cases are read on. */
const NOW = new Date(2026, 10, 29, 12, 0).getTime();
const at = (day: number, hour: number, minute: number, year = 2026) =>
  new Date(year, 10, day, hour, minute).getTime();

describe("dayText", () => {
  test("today and yesterday say the time; before that, the short date", () => {
    expect(dayText(at(29, 9, 24), NOW)).toBe(
      `today ${clockText(at(29, 9, 24))}`,
    );
    expect(dayText(at(29, 9, 24), NOW)).toMatch(/^today 09:24$/u);
    expect(dayText(at(28, 18, 2), NOW)).toMatch(/^yesterday 18:02$/u);
    const older = dayText(at(26, 7, 0), NOW);
    expect(older).toBe(
      new Date(at(26, 7, 0)).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
      }),
    );
    expect(older).not.toContain("07:00");
  });

  test("a date of another year carries its year", () => {
    expect(dayText(at(26, 7, 0, 2025), NOW)).toContain("2025");
    expect(dayText(at(26, 7, 0), NOW)).not.toContain("2026");
  });

  test("yesterday is the calendar day, not 24 hours: just after midnight, 23:59 is yesterday", () => {
    const justAfter = new Date(2026, 10, 29, 0, 5).getTime();
    expect(dayText(at(28, 23, 59), justAfter)).toMatch(/^yesterday 23:59$/u);
  });

  test("a day the clocks change on is still one day: 23- and 25-hour days count as one (fix 2, L3)", () => {
    const before = process.env["TZ"];
    process.env["TZ"] = "Europe/Berlin";
    try {
      // 29 Mar 2026 is 23 hours long in Berlin (clocks forward at 02:00), 25 Oct 25.
      const springNoon = new Date(2026, 2, 30, 12, 0).getTime();
      const springDay = new Date(2026, 2, 29, 10, 0).getTime();
      // The zone took: the day really is 23 hours long here.
      expect(
        new Date(2026, 2, 30).getTime() - new Date(2026, 2, 29).getTime(),
      ).toBe(23 * 3_600_000);
      expect(dayText(springDay, springNoon)).toMatch(/^yesterday 10:00$/u);
      const autumnNoon = new Date(2026, 9, 26, 12, 0).getTime();
      const autumnDay = new Date(2026, 9, 25, 10, 0).getTime();
      expect(dayText(autumnDay, autumnNoon)).toMatch(/^yesterday 10:00$/u);
      // Two days back over the short day is a date, not yesterday.
      expect(
        dayText(new Date(2026, 2, 28, 23, 0).getTime(), springNoon),
      ).not.toContain("yesterday");
    } finally {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    }
  });

  test("a timestamp ahead of the clock is never yesterday: later today is today, tomorrow is its date (fix 2, L3)", () => {
    expect(dayText(at(29, 12, 3), NOW)).toMatch(/^today 12:03$/u);
    const tomorrow = dayText(at(30, 9, 0), NOW);
    expect(tomorrow).not.toContain("yesterday");
    expect(tomorrow).not.toContain("today");
    expect(tomorrow).toBe(
      new Date(at(30, 9, 0)).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
      }),
    );
  });

  test("the hover is the full date and time", () => {
    expect(fullDateText(at(26, 7, 0))).toBe(
      new Date(at(26, 7, 0)).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    );
    expect(whenText(at(26, 7, 0))).toBe(fullDateText(at(26, 7, 0)));
  });
});

describe("every formatter that names a day says it the one way", () => {
  test("the goal session picker, the importer's picker, Agent sessions and the age past a day", () => {
    const yesterday = at(28, 18, 2);
    const expected = dayText(yesterday, NOW);
    expect(sessionWhen(yesterday, NOW)).toBe(expected);
    expect(importerSessionWhen(yesterday, NOW)).toBe(expected);
    expect(lastActivityLabel(yesterday, NOW, false)).toBe(expected);
    expect(ageText(yesterday - 86_400_000, NOW)).toBe(
      dayText(yesterday - 86_400_000, NOW),
    );
    // Within a day the age stays relative (A8's Updated column).
    expect(ageText(NOW - 2 * 3_600_000, NOW)).toBe("2 h");
  });
});
