/**
 * The URL grammar: what each inventory row's path is, what garbage means, and what
 * replaying a place does to the state.
 *
 * `place.ts` has no DOM, no router and no server, which is the point of it being its own
 * module — so most of this file is plain table-driven assertions about strings. The last
 * section is not: {@link applyPlace} drives a real `App` against `FakeServer`, because the
 * claim being tested there is that calling `App`'s own methods in the right order lands in
 * the state the place names, and the ordering is the part that can be wrong (`openTarget`
 * resets `navItem` to `goals`, so anything built on top of it has to come after).
 *
 * **Every test owns its own `App` and its own double**, the convention `app.test.ts`
 * records: a shared one makes the ordering tests depend on the order they run in.
 */
import { describe, expect, test } from "bun:test";

import { App } from "../src/lib/app.svelte";
import { navItems } from "../src/lib/mock";
import {
  PLAIN_SECTIONS,
  applyPlace,
  constraintPlace,
  factPlace,
  parsePath,
  pathOf,
  placeOf,
  type Place,
} from "../src/lib/place";
import { historyWrite } from "../src/lib/placeHistory";
import { FakeCountdown } from "./fakeCountdown";
import {
  attemptNarration,
  FakeServer,
  importerSessionView,
  ok,
  targetSummary,
} from "./fakeServer";

/** Lets everything already in flight finish. `openTarget` is fire-and-forget. */
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

const T = "acme-corp";

/**
 * The design's addressable inventory, as a table.
 *
 * Both directions are checked against these literal strings rather than against each
 * other, because a round-trip alone would hold just as well for a grammar that formatted
 * every place as `/x/y/z`. The paths here are the ones written in the design doc, and a
 * saved link is a promise about exactly this text.
 */
const INVENTORY: readonly (readonly [string, Place])[] = [
  ["/", { kind: "targets" }],
  ["/t/acme-corp", { kind: "target", targetId: T }],
  [
    "/t/acme-corp/findings",
    { kind: "section", targetId: T, section: "findings" },
  ],
  // One finding's page, and an old revision of it read-only (findings loop F6a).
  [
    "/t/acme-corp/findings/F-6",
    { kind: "finding", targetId: T, findingId: "F-6" },
  ],
  [
    "/t/acme-corp/findings/F-6?revision=2",
    { kind: "finding", targetId: T, findingId: "F-6", revision: 2 },
  ],
  // One check session, open to read (A7 E9, E10): a positive's, and a report's two stages.
  [
    "/t/acme-corp/agent-sessions/triage/trun_1",
    { kind: "checkSession", targetId: T, check: "triage", runId: "trun_1" },
  ],
  [
    "/t/acme-corp/agent-sessions/report-triage/rrun_1",
    {
      kind: "checkSession",
      targetId: T,
      check: "report-triage",
      runId: "rrun_1",
    },
  ],
  [
    "/t/acme-corp/agent-sessions/report-review/rrun_1",
    {
      kind: "checkSession",
      targetId: T,
      check: "report-review",
      runId: "rrun_1",
    },
  ],
  [
    "/t/acme-corp/goals/goal_1",
    { kind: "goal", targetId: T, goalId: "goal_1", tab: "overview" },
  ],
  [
    "/t/acme-corp/goals/goal_1/settings",
    { kind: "goal", targetId: T, goalId: "goal_1", tab: "settings" },
  ],
  [
    "/t/acme-corp/goals/goal_1/chat",
    { kind: "goal", targetId: T, goalId: "goal_1", tab: "chat" },
  ],
  ["/t/acme-corp/assets/scope", { kind: "scope", targetId: T }],
  [
    "/t/acme-corp/assets/chat/ses_1",
    { kind: "chat", targetId: T, sessionId: "ses_1" },
  ],
  // The importer on its empty session, before a first message gives it an id (U8).
  ["/t/acme-corp/assets/chat", { kind: "newChat", targetId: T }],
  // An attempt's worker transcript, under its goal and intent (bug-forge C3, A12).
  [
    "/t/acme-corp/goals/goal-1/intents/intent-1/attempts/attempt-7",
    {
      kind: "attempt",
      targetId: T,
      attemptId: "attempt-7",
      goalId: "goal-1",
      intentId: "intent-1",
    },
  ],
  // The intent's own page (A20, round intentpage), one level above its attempts'.
  [
    "/t/acme-corp/goals/goal-1/intents/intent-1",
    { kind: "intent", targetId: T, goalId: "goal-1", intentId: "intent-1" },
  ],
  // The Observations page and the Event log (round obev), bare and with every filter.
  ["/t/acme-corp/observations", { kind: "observations", targetId: T }],
  [
    "/t/acme-corp/observations?q=refund+twice&outcome=triage_pending&goal=goal_2&page=3&size=50&o=obs_000145_a",
    {
      kind: "observations",
      targetId: T,
      q: "refund twice",
      outcome: "triage_pending",
      goal: "goal_2",
      page: 3,
      pageSize: 50,
      open: "obs_000145_a",
    },
  ],
  // One observation on its own page (A19, round obspage).
  [
    "/t/acme-corp/observations/obs_000145_a",
    { kind: "observation", targetId: T, observationId: "obs_000145_a" },
  ],
  ["/t/acme-corp/events", { kind: "events", targetId: T }],
  [
    "/t/acme-corp/events?q=refund&kinds=planner%2Cattempts&page=2&size=100",
    {
      kind: "events",
      targetId: T,
      q: "refund",
      groups: ["planner", "attempts"],
      page: 2,
      pageSize: 100,
    },
  ],
  [
    "/t/acme-corp/settings/goal-defaults",
    { kind: "targetSettings", targetId: T, page: "goal-defaults" },
  ],
  [
    "/t/acme-corp/settings/agents",
    { kind: "targetSettings", targetId: T, page: "agents" },
  ],
  // Target settings › Briefs and one brief read-only (A10 B1, B4; bug-forge E).
  [
    "/t/acme-corp/settings/briefs",
    { kind: "targetSettings", targetId: T, page: "briefs" },
  ],
  [
    "/t/acme-corp/settings/briefs/worker-attempt",
    {
      kind: "targetSettings",
      targetId: T,
      page: "briefs",
      brief: "worker-attempt",
    },
  ],
];

describe("the addressable inventory", () => {
  for (const [path, place] of INVENTORY) {
    test(`${place.kind} formats as ${path}`, () => {
      expect(pathOf(place)).toBe(path);
    });

    test(`${path} parses back to the same place`, () => {
      expect(parsePath(path)).toEqual(place);
    });
  }

  test("every section of the rail has a path", () => {
    /*
     * The rail is the list of sections an operator can reach by clicking, so a section
     * missing from the grammar is a page with no link to it. `goals` and `assets` are
     * covered by their own cases — a target's landing page and the Scope page's addresses — which is
     * why they are not in `PLAIN_SECTIONS`.
     */
    for (const item of navItems) {
      const addressable =
        item.id === "goals" ||
        item.id === "assets" ||
        item.id === "surface" ||
        // Their own places, with filters in the query (round obev).
        item.id === "observations" ||
        item.id === "events" ||
        PLAIN_SECTIONS.some((section) => section === item.id);
      expect(addressable).toBe(true);
    }
  });

  test("the Surface graph keeps its goal, query and open node in the query string (SGP)", () => {
    const bare: Place = { kind: "surface", targetId: T };
    expect(pathOf(bare)).toBe("/t/acme-corp/surface");
    expect(parsePath(pathOf(bare))).toEqual(bare);
    const full: Place = {
      kind: "surface",
      targetId: T,
      goal: "whole",
      query: "kind:cookie has:observation",
      node: "GET shop.test:8080/api/orders/{id} cookie: session",
    };
    expect(parsePath(pathOf(full))).toEqual(full);
  });

  test("each plain section round-trips under its own id", () => {
    for (const section of PLAIN_SECTIONS) {
      const place: Place = { kind: "section", targetId: T, section };
      expect(pathOf(place)).toBe(`/t/acme-corp/${section}`);
      expect(parsePath(pathOf(place))).toEqual(place);
    }
  });

  test("an id with a slash in it survives the trip", () => {
    // Ids come from the server and nothing promises they are URL-safe. A goal id with a
    // separator in it would otherwise parse as two segments and name a different goal.
    const place: Place = {
      kind: "goal",
      targetId: "acme/corp",
      goalId: "goal/1",
      tab: "intents",
    };
    expect(pathOf(place)).toBe("/t/acme%2Fcorp/goals/goal%2F1/intents");
    expect(parsePath(pathOf(place))).toEqual(place);
  });
});

/**
 * What a string that is not an inventory row means.
 *
 * "The nearest place that exists" is one level out, not the root: an unknown section on a
 * known target is still that target, because the target is the part of the link that was
 * right. Each row here is a shape a real bookmark goes wrong in — a hand-edited path, a
 * link wrapped by a mail client, an id that has since grown a character.
 */
const GARBAGE: readonly (readonly [string, Place])[] = [
  ["", { kind: "targets" }],
  ["/", { kind: "targets" }],
  ["//", { kind: "targets" }],
  ["/t", { kind: "targets" }],
  ["/t/", { kind: "targets" }],
  ["/t//", { kind: "targets" }],
  ["/nonsense", { kind: "targets" }],
  ["/nonsense/acme-corp/goals", { kind: "targets" }],
  // The root segment is a literal, and a path is case-sensitive. `/T/...` is a root this
  // grammar does not have rather than a spelling of the one it does.
  ["/T/acme-corp", { kind: "targets" }],
  ["/t/acme-corp/", { kind: "target", targetId: T }],
  ["/t//acme-corp", { kind: "target", targetId: T }],
  ["t/acme-corp", { kind: "target", targetId: T }],
  ["/t/acme-corp#somewhere", { kind: "target", targetId: T }],
  ["/t/acme-corp?filter=uncovered", { kind: "target", targetId: T }],
  ["/t/acme-corp/nonsense", { kind: "target", targetId: T }],
  // The goal list is the target's landing page, so a goals path with no goal is that.
  ["/t/acme-corp/goals", { kind: "target", targetId: T }],
  ["/t/acme-corp/goals/", { kind: "target", targetId: T }],
  // A tab this app does not have is the goal on its landing tab: the resource is named.
  [
    "/t/acme-corp/goals/goal_1/notes",
    { kind: "goal", targetId: T, goalId: "goal_1", tab: "overview" },
  ],
  [
    "/t/acme-corp/goals/goal_1/overview",
    { kind: "goal", targetId: T, goalId: "goal_1", tab: "overview" },
  ],
  // Target settings with no page, or a page this build does not have yet: Goal defaults.
  [
    "/t/acme-corp/settings",
    { kind: "targetSettings", targetId: T, page: "goal-defaults" },
  ],
  [
    "/t/acme-corp/settings/quotas",
    { kind: "targetSettings", targetId: T, page: "goal-defaults" },
  ],
  // Where an older build put the defaults page.
  [
    "/t/acme-corp/goals/defaults",
    { kind: "targetSettings", targetId: T, page: "goal-defaults" },
  ],
  // A definition under Agents opens read-only (A10 T5, bug-forge D).
  [
    "/t/acme-corp/settings/agents/main-agent",
    {
      kind: "targetSettings",
      targetId: T,
      page: "agents",
      agent: "main-agent",
    },
  ],
  // Goal defaults has no items under it: the page itself.
  [
    "/t/acme-corp/settings/goal-defaults/extra",
    { kind: "targetSettings", targetId: T, page: "goal-defaults" },
  ],
  // The Estate tab's addresses, and the Assets page without a tab or with one it never
  // had (round estate): the tab is the Surface graph now, and its old address lands there
  // — never on a blank page — with the scope filter it named as the graph's own.
  ["/t/acme-corp/assets", { kind: "surface", targetId: T }],
  ["/t/acme-corp/assets/", { kind: "surface", targetId: T }],
  ["/t/acme-corp/assets/estate", { kind: "surface", targetId: T }],
  ["/t/acme-corp/assets/nonsense", { kind: "surface", targetId: T }],
  [
    "/t/acme-corp/assets/estate?filter=uncovered",
    { kind: "surface", targetId: T, query: "scope:uncovered" },
  ],
  [
    "/t/acme-corp/assets/estate?filter=in",
    { kind: "surface", targetId: T, query: "scope:in" },
  ],
  [
    "/t/acme-corp/assets/estate?filter=out",
    { kind: "surface", targetId: T, query: "scope:excluded" },
  ],
  [
    "/t/acme-corp/assets?filter=uncovered",
    { kind: "surface", targetId: T, query: "scope:uncovered" },
  ],
  // A chat with no session named is the importer on an empty session (U8), not the Estate
  // tab it used to fall to.
  ["/t/acme-corp/assets/chat/", { kind: "newChat", targetId: T }],
  // `attempts` is a collection with no page of its own; with Workers gone (round obev) it is
  // one level out, the target.
  ["/t/acme-corp/attempts", { kind: "target", targetId: T }],
  ["/t/acme-corp/attempts/", { kind: "target", targetId: T }],
  [
    "/t/acme-corp/attempts/attempt-7/raw",
    { kind: "attempt", targetId: T, attemptId: "attempt-7" },
  ],
  // The older path to an attempt, read and never written once its goal is known (C3).
  [
    "/t/acme-corp/attempts/attempt-7",
    { kind: "attempt", targetId: T, attemptId: "attempt-7" },
  ],
  // Percent-encoding, decoded where it can be and left alone where it cannot: a stray `%`
  // is a `URIError` from `decodeURIComponent`, and this parser has no failure mode to put
  // it in. It names no target the server holds, which is a different slice's answer.
  ["/t/acme%20corp", { kind: "target", targetId: "acme corp" }],
  ["/t/100%", { kind: "target", targetId: "100%" }],
  [
    "/t/acme-corp/goals/goal%ZZ",
    { kind: "goal", targetId: T, goalId: "goal%ZZ", tab: "overview" },
  ],
];

describe("a path that is not one of ours", () => {
  for (const [path, place] of GARBAGE) {
    test(`${path === "" ? "an empty string" : path} is ${place.kind}`, () => {
      expect(parsePath(path)).toEqual(place);
    });
  }

  /**
   * Totality, over more strings than a table can hold.
   *
   * Every combination of three segments from a pool of the things that break parsers —
   * empty, a separator inside a segment, a half-written escape, each of the grammar's own
   * keywords out of position. The two claims are the ones the design asks for: nothing
   * throws, and what comes back is a place the grammar can write down again and read back
   * identically. The second is the stronger of the two — it is what says the parser
   * normalises rather than inventing places that cannot survive a round trip.
   */
  test("nothing throws, and everything normalises", () => {
    const pool = [
      "",
      "t",
      "acme-corp",
      "goals",
      "assets",
      "attempts",
      "estate",
      "chat",
      "settings",
      "%",
      "a/b",
      "..",
    ];
    let checked = 0;
    for (const first of pool) {
      for (const second of pool) {
        for (const third of pool) {
          const path = `/${first}/${second}/${third}`;
          const place = parsePath(path);
          expect(parsePath(pathOf(place))).toEqual(place);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(pool.length ** 3);
  });
});

describe("the Estate tab's old filter, on the Surface graph (round estate)", () => {
  const queryOf = (query: string): string | undefined => {
    const place = parsePath(`/t/acme-corp/assets/estate${query}`);
    expect(place.kind).toBe("surface");
    return place.kind === "surface" ? place.query : "";
  };

  test("an absent, misspelled or impossible filter is the graph with no scope filter", () => {
    // A query parameter says how you were looking at a page, not which page it is, so
    // getting it wrong must still land. Every one of these is a link that made it into a
    // bookmark somehow.
    expect(queryOf("")).toBeUndefined();
    expect(queryOf("?")).toBeUndefined();
    expect(queryOf("?filter=")).toBeUndefined();
    expect(queryOf("?filter=all")).toBeUndefined();
    expect(queryOf("?filter=nonsense")).toBeUndefined();
    expect(queryOf("?filter=UNCOVERED")).toBeUndefined();
    expect(queryOf("?filter=in-scope")).toBeUndefined();
    expect(queryOf("?other=uncovered")).toBeUndefined();
    // A word every object has is not a filter either.
    expect(queryOf("?filter=constructor")).toBeUndefined();
  });

  test("a filter is read beside other parameters, in any order", () => {
    expect(queryOf("?filter=uncovered&q=admin")).toBe("scope:uncovered");
    expect(queryOf("?q=admin&filter=uncovered")).toBe("scope:uncovered");
  });

  test("a repeated filter takes the first", () => {
    // Arbitrary, and the alternative is worse: a link with two answers has to resolve to
    // one, and the first is the one a reader sees.
    expect(queryOf("?filter=in&filter=uncovered")).toBe("scope:in");
  });

  test("the old address is read and never written: the graph's own is", () => {
    expect(pathOf(parsePath("/t/acme-corp/assets/estate?filter=out"))).toBe(
      "/t/acme-corp/surface?q=scope%3Aexcluded",
    );
    expect(pathOf(parsePath("/t/acme-corp/assets"))).toBe(
      "/t/acme-corp/surface",
    );
  });

  test("a filter on a path that has no filter is ignored, not carried", () => {
    // Otherwise `pathOf` would drop it and the place would not survive its own round trip.
    expect(parsePath("/t/acme-corp/assets/scope?filter=uncovered")).toEqual({
      kind: "scope",
      targetId: T,
    });
    expect(parsePath("/t/acme-corp/findings?filter=uncovered")).toEqual({
      kind: "section",
      targetId: T,
      section: "findings",
    });
  });
});

describe("reading the place out of the state", () => {
  test("a fresh app is the target list", () => {
    // Constructed with no arguments on purpose: `placeOf` must not need a server, a
    // countdown or a router, because the shell will call it on a tab that has not
    // connected to anything yet.
    expect(placeOf(new App())).toEqual({ kind: "targets" });
  });

  test("Connect, the rail and the New target page are all the root", () => {
    // Connect is a gate rather than a place — it is what is shown while the app does not
    // yet know whether it is signed in — and a half-filled form is view state. Neither is
    // a thing to bookmark.
    const app = new App(new FakeServer(), new FakeCountdown());
    expect(placeOf(app)).toEqual({ kind: "targets" });
    app.screen = "welcome";
    expect(placeOf(app)).toEqual({ kind: "targets" });
    app.openNewTarget();
    expect(placeOf(app)).toEqual({ kind: "targets" });
  });

  test("a target on screen with nothing open is still the root", () => {
    // `viewTargetId` is what says which target's data is on screen, and it is empty until
    // `openTarget` moves it. A screen that claims to be on a target without one is not a
    // place a link can name.
    const app = new App(new FakeServer(), new FakeCountdown());
    app.screen = "target";
    expect(placeOf(app)).toEqual({ kind: "targets" });
  });

  test("a section this grammar does not know is the target's own page", () => {
    // Rather than a path that cannot be read back. The rail's ids and `PLAIN_SECTIONS`
    // agree today, and the test above keeps them agreeing; this is what happens if they
    // ever stop.
    const app = new App(new FakeServer(), new FakeCountdown());
    app.screen = "target";
    app.viewTargetId = T;
    app.navItem = "something-later";
    expect(placeOf(app)).toEqual({ kind: "target", targetId: T });
  });
});

/* ── Replay ──────────────────────────────────────────────────────────────────── */

const connected = async (
  arrange: (fake: FakeServer) => void = () => {},
): Promise<App> => {
  const fake = new FakeServer();
  fake.onTargets = () =>
    ok([
      targetSummary({ id: T, name: T }),
      targetSummary({ id: "other-corp" }),
    ]);
  fake.onImporterSessions = () =>
    ok({ sessions: [importerSessionView({ sessionId: "ses_1" })] });
  arrange(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  return app;
};

/** Signed in, then dropped straight into a place, with its reads let finish. */
const landed = async (
  place: Place,
  arrange: (fake: FakeServer) => void = () => {},
): Promise<App> => {
  const app = await connected(arrange);
  applyPlace(app, place);
  await settle();
  return app;
};

describe("the section Needs you took the place of (round needsyou)", () => {
  test("an old Blockers link is Needs you, which is what is written", () => {
    expect(parsePath("/t/acme-corp/blockers")).toEqual({
      kind: "section",
      targetId: "acme-corp",
      section: "needs-you",
    });
    expect(pathOf(parsePath("/t/acme-corp/blockers"))).toBe(
      "/t/acme-corp/needs-you",
    );
  });
});

describe("replaying a place", () => {
  test("the target list leaves the target", async () => {
    const app = await landed({ kind: "target", targetId: T });
    applyPlace(app, { kind: "targets" });
    expect(app.screen).toBe("welcome");
    expect(placeOf(app)).toEqual({ kind: "targets" });
  });

  test("a target lands on its goal list", async () => {
    const app = await landed({ kind: "target", targetId: T });
    expect(app.screen).toBe("target");
    expect(app.selectedId).toBe(T);
    expect(app.viewTargetId).toBe(T);
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("");
  });

  test("a section opens that section", async () => {
    const app = await landed({
      kind: "section",
      targetId: T,
      section: "findings",
    });
    expect(app.viewTargetId).toBe(T);
    expect(app.navItem).toBe("findings");
  });

  test("a section is reached after the target, not before it", async () => {
    /*
     * The ordering this module exists to get right. `openTarget` resets `navItem` to
     * `goals` — it is how an operator always lands on Goals — so a replay that set the
     * section first would arrive on Goals every time and the bug would look like a section
     * link that does not work.
     */
    const app = await landed({
      kind: "section",
      targetId: T,
      section: "agent-sessions",
    });
    expect(app.navItem).toBe("agent-sessions");
    expect(placeOf(app)).toEqual({
      kind: "section",
      targetId: T,
      section: "agent-sessions",
    });
  });

  test("a goal opens the goal, on the Goals section, on the tab the path names", async () => {
    const app = await landed({
      kind: "goal",
      targetId: T,
      goalId: "goal_1",
      tab: "planner",
    });
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("goal_1");
    expect(app.openGoalTab).toBe("planner");
  });

  test("another tab of the goal already open changes the tab and reads nothing again", async () => {
    const app = await landed({
      kind: "goal",
      targetId: T,
      goalId: "goal_1",
      tab: "overview",
    });
    app.goalMessage = "kept across tabs";
    await applyPlace(app, {
      kind: "goal",
      targetId: T,
      goalId: "goal_1",
      tab: "chat",
    });
    expect(app.openGoalTab).toBe("chat");
    // Reopening the goal would have cleared the conversation's draft.
    expect(app.goalMessage).toBe("kept across tabs");
  });

  test("Target settings opens on Goal defaults with no goal open, and Goals leaves it", async () => {
    const app = await landed({
      kind: "targetSettings",
      targetId: T,
      page: "goal-defaults",
    });
    expect(app.navItem).toBe("settings");
    expect(app.targetSettingsPage).toBe("goal-defaults");
    expect(app.openGoalId).toBe("");
    expect(placeOf(app)).toEqual({
      kind: "targetSettings",
      targetId: T,
      page: "goal-defaults",
    });
    applyPlace(app, { kind: "target", targetId: T });
    expect(app.navItem).toBe("goals");
  });

  test("the sidenav's Settings button opens Target settings, addressable", async () => {
    const app = await landed({ kind: "target", targetId: T });
    app.toSettings();
    expect(placeOf(app)).toEqual({
      kind: "targetSettings",
      targetId: T,
      page: "goal-defaults",
    });
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/settings/goal-defaults");
  });

  test("the goal list closes a goal that is open", async () => {
    // The way *back* out of a goal, which is what Back will need of it: `openTarget` is
    // skipped for a target already open, so `toSection("goals")` is what closes the goal.
    const app = await landed({
      kind: "goal",
      targetId: T,
      goalId: "goal_1",
      tab: "overview",
    });
    applyPlace(app, { kind: "target", targetId: T });
    expect(app.openGoalId).toBe("");
    expect(app.navItem).toBe("goals");
  });

  test("the Estate tab's old address opens the Surface graph on its scope filter", async () => {
    const app = await landed(
      parsePath("/t/acme-corp/assets/estate?filter=uncovered"),
    );
    expect(app.navItem).toBe("surface");
    expect(app.surfaceGraph.query).toBe("scope:uncovered");
  });

  test("the scope opens the Scope page", async () => {
    const app = await landed({ kind: "scope", targetId: T });
    expect(app.navItem).toBe("assets");
  });

  test("a chat from a cold load opens the Auto-load page on that session", async () => {
    /*
     * **Cold on purpose**, because that is the case the whole feature is for: a bookmark
     * opened the next morning, with nothing read yet. The session has to be in the
     * importer's own index before it can be selected, and the index arrives a round trip
     * after the target is opened — so `openImporterSession` reads it first rather than
     * `openImporter` dropping an id it cannot find. The warm case goes through the same
     * method and skips the read.
     */
    const app = await landed({ kind: "chat", targetId: T, sessionId: "ses_1" });

    expect(app.navItem).toBe("assets");
    expect(app.importerOpen).toBe(true);
    expect(app.importer.currentId).toBe("ses_1");
    expect(app.importer.current?.indexed).toBe(true);
    expect(placeOf(app)).toEqual({
      kind: "chat",
      targetId: T,
      sessionId: "ses_1",
    });
  });

  test("the importer on an empty session keeps its own place, and Start a new session goes back to it (U8)", async () => {
    // Found in U3's review: the empty session's place was the Estate tab, so a reload of a
    // new session, or of "Start a new session", landed off the importer.
    const app = await landed({ kind: "newChat", targetId: T });
    expect(app.importerOpen).toBe(true);
    expect(app.importer.current?.tally.messages).toBe(0);
    expect(placeOf(app)).toEqual({ kind: "newChat", targetId: T });
    // On a listed session, then "Start a new session": the empty one's place again.
    applyPlace(app, { kind: "chat", targetId: T, sessionId: "ses_1" });
    await settle();
    expect(placeOf(app)).toEqual({
      kind: "chat",
      targetId: T,
      sessionId: "ses_1",
    });
    app.importer.start();
    expect(placeOf(app)).toEqual({ kind: "newChat", targetId: T });
    // Back to the session and forward to the empty one: the same empty thread, not a
    // second one stacked beside it.
    const empties = () =>
      app.importer.sessions.filter((each) => each.tally.messages === 0).length;
    const before = empties();
    app.importer.open("ses_1");
    applyPlace(app, { kind: "newChat", targetId: T });
    await settle();
    expect(placeOf(app)).toEqual({ kind: "newChat", targetId: T });
    expect(empties()).toBe(before);
  });

  test("a chat whose session is gone does not open the page on the wrong one", async () => {
    /*
     * A bookmark outlives the thing it names, and an importer session is the likeliest of
     * them to go: the index is the importer's own and a session falls out of it. The link
     * then goes nowhere rather than opening the Auto-load page on an empty conversation
     * that looks like the one that was asked for.
     *
     * **The surface is now the arrival's, which is S5.** The sentence used to go to
     * `agentSessionsNote`, the Agent sessions list's own line, which nothing on the Assets
     * page or the goal list reads — so the operator who clicked a row was told and the
     * operator who opened the link cold was not. It goes to `arrivalNote`, which the shell
     * renders above every screen, and the fallback goes to the target's Agent sessions
     * list: the page that answers the question the link asked, which is what conversations
     * this target has.
     */
    const app = await landed(
      { kind: "chat", targetId: T, sessionId: "ses_1" },
      (fake) => {
        fake.onImporterSessions = () => ok({ sessions: [] });
      },
    );

    expect(app.importerOpen).toBe(false);
    expect(app.arrivalNote).toContain("no longer in the importer's own list");
    // The target's Agent sessions list, which is the nearest place that exists *and* has
    // something to say about conversations. `/t/<id>/assets` is nearer in the path and
    // answers a different question.
    expect(placeOf(app)).toEqual({
      kind: "section",
      targetId: T,
      section: "agent-sessions",
    });
  });

  test("an older attempt link reads the transcript and lands on the attempt's own page under its goal (bug-forge C3, A12)", async () => {
    const app = await landed(
      { kind: "attempt", targetId: T, attemptId: "attempt-7" },
      (fake) => {
        fake.onAttemptNarration = (_b, targetId, attemptId) =>
          ok(
            attemptNarration({
              targetId,
              attemptId,
              goalId: "goal-1",
              intentId: "intent-1",
            }),
          );
      },
    );
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("goal-1");
    expect(app.openGoalTab).toBe("intents");
    expect(app.transcriptAttemptId).toBe("attempt-7");
    expect(app.attemptPageOpen).toBe(true);
    expect(placeOf(app)).toEqual({
      kind: "attempt",
      targetId: T,
      attemptId: "attempt-7",
      goalId: "goal-1",
      intentId: "intent-1",
    });
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal-1/intents/intent-1/attempts/attempt-7",
    );
    // The Intents tab's own link puts the attempt page away: the list again.
    void applyPlace(app, {
      kind: "goal",
      targetId: T,
      goalId: "goal-1",
      tab: "intents",
    });
    expect(app.attemptPageOpen).toBe(false);
    expect(app.transcriptAttemptId).toBe("");
  });

  test("every place reads back as itself", async () => {
    /*
     * The state round-trip, which is the one that matters for the address bar: a place
     * replayed and then read back out of the state must be the place that was asked for,
     * or the URL will be rewritten to something else the moment the shell reflects it.
     *
     * Every row of the inventory, cold, from a fresh `App` each time. The target list is
     * the one exception — it needs no target and has its own test above.
     */
    for (const [, place] of INVENTORY) {
      if (place.kind === "targets") continue;
      // An attempt's transcript names its goal and intent, as the server's does.
      const app = await landed(place, (fake) => {
        if (place.kind !== "attempt") return;
        fake.onAttemptNarration = (_b, targetId, attemptId) =>
          ok(
            attemptNarration({
              targetId,
              attemptId,
              goalId: place.goalId ?? "",
              intentId: place.intentId ?? "",
            }),
          );
      });
      expect(placeOf(app)).toEqual(place);
    }
  });

  test("a check session is left for the list, for another check and for another section", async () => {
    const triage: Place = {
      kind: "checkSession",
      targetId: T,
      check: "triage",
      runId: "trun_1",
    };
    const list: Place = {
      kind: "section",
      targetId: T,
      section: "agent-sessions",
    };
    const app = await landed(triage);
    expect(app.triage.session?.run.runId).toBe("trun_1");
    // Back to the list, and Forward to the session again.
    applyPlace(app, list);
    expect(placeOf(app)).toEqual(list);
    applyPlace(app, triage);
    expect(placeOf(app)).toEqual(triage);
    // Another check's address, the first still open: only the second is.
    const review: Place = {
      ...triage,
      check: "report-review",
      runId: "rrun_1",
    };
    applyPlace(app, review);
    expect(placeOf(app)).toEqual(review);
    applyPlace(app, triage);
    expect(placeOf(app)).toEqual(triage);
    // Another section and back by the rail is the list, not the session left open.
    app.toSection("facts");
    app.toSection("agent-sessions");
    expect(placeOf(app)).toEqual(list);
  });

  test("a check session already open is not read again", async () => {
    const place: Place = {
      kind: "checkSession",
      targetId: T,
      check: "triage",
      runId: "trun_1",
    };
    const app = await landed(place);
    const held = app.triage.session;
    applyPlace(app, place);
    expect(app.triage.session === held).toBe(true);
  });

  test("opening a check session retires the arrival note, so its history entry is added and the list's is kept", async () => {
    const app = await landed({
      kind: "section",
      targetId: T,
      section: "agent-sessions",
    });
    app.arrivalNote = "That chat is gone.";
    app.showCheckSession("triage", "trun_1");
    expect(app.arrivalNote).toBe("");
    expect(
      historyWrite(
        { pathname: "/t/acme-corp/agent-sessions", search: "" },
        pathOf(placeOf(app)),
      ),
    ).toBe("push");
  });

  test("a check address with an unknown kind or no run is the list", () => {
    for (const path of [
      "/t/acme-corp/agent-sessions/triage",
      "/t/acme-corp/agent-sessions/worker/run_1",
    ])
      expect(parsePath(path)).toEqual({
        kind: "section",
        targetId: T,
        section: "agent-sessions",
      });
  });

  test("moving between targets re-opens the target", async () => {
    // `openTarget` is skipped for the target already open and must not be skipped for
    // another one: it is the only place `viewTargetId` moves, and it is what re-reads the
    // counts, the goals and the live feed for the target being arrived at.
    const app = await landed({
      kind: "section",
      targetId: T,
      section: "findings",
    });
    applyPlace(app, { kind: "target", targetId: "other-corp" });
    await settle();
    expect(app.viewTargetId).toBe("other-corp");
    expect(app.selectedId).toBe("other-corp");
    expect(app.navItem).toBe("goals");
  });

  test("a place reached from the target list opens the target", async () => {
    // `toAllTargets` leaves `viewTargetId` where it was, so "the same target" is not
    // enough to decide the target is open: the screen has to say so too.
    const app = await landed({
      kind: "section",
      targetId: T,
      section: "facts",
    });
    applyPlace(app, { kind: "targets" });
    applyPlace(app, { kind: "section", targetId: T, section: "facts" });
    await settle();
    expect(app.screen).toBe("target");
    expect(app.viewTargetId).toBe(T);
    expect(app.navItem).toBe("facts");
  });
});

describe("an intent on the Intents tab (slice 5b fix 1, L7)", () => {
  test("travels in the query, round trips, and is dropped on every other tab", () => {
    const path = "/t/acme/goals/goal_1/intents?intent=int_9";
    expect(parsePath(path)).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "intents",
      intent: "int_9",
    });
    expect(pathOf(parsePath(path))).toBe(path);
    expect(parsePath("/t/acme/goals/goal_1/chat?intent=int_9")).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "chat",
    });
  });

  test("an observation in the intent's details travels with it, and only with it (goal port G2, G1 review N3)", () => {
    const path =
      "/t/acme/goals/goal_1/intents?intent=int_9&observation=obs_000003_att_1";
    expect(parsePath(path)).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "intents",
      intent: "int_9",
      observation: "obs_000003_att_1",
    });
    expect(pathOf(parsePath(path))).toBe(path);
    expect(
      parsePath("/t/acme/goals/goal_1/intents?observation=obs_000003_att_1"),
    ).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "intents",
    });
  });

  test("opening another intent replaces the entry rather than adding one", () => {
    expect(
      historyWrite(
        {
          pathname: "/t/acme/goals/goal_1/intents",
          search: "?intent=int_1",
        },
        "/t/acme/goals/goal_1/intents?intent=int_2",
      ),
    ).toBe("replace");
  });
});

describe("one constraint and one fact in the address (round savepause1)", () => {
  test("each travels in the query, round trips, and is dropped on another section", () => {
    const rule = "/t/acme/constraints?constraint=con_9";
    const fact = "/t/acme/facts?fact=fact_9";
    expect(parsePath(rule)).toEqual(constraintPlace("acme", "con_9"));
    expect(pathOf(constraintPlace("acme", "con_9"))).toBe(rule);
    expect(parsePath(fact)).toEqual(factPlace("acme", "fact_9"));
    expect(pathOf(factPlace("acme", "fact_9"))).toBe(fact);
    expect(parsePath("/t/acme/facts?constraint=con_9")).toEqual({
      kind: "section",
      targetId: "acme",
      section: "facts",
    });
    expect(parsePath("/t/acme/constraints?constraint=")).toEqual({
      kind: "section",
      targetId: "acme",
      section: "constraints",
    });
  });

  test("the place opens it, the app says it back, and the section by itself drops it", async () => {
    const app = await landed(constraintPlace(T, "con_9"));
    expect(app.navItem).toBe("constraints");
    expect(app.constraints.openId).toBe("con_9");
    expect(placeOf(app)).toEqual(constraintPlace(T, "con_9"));
    applyPlace(app, factPlace(T, "fact_9"));
    await settle();
    expect(app.constraints.openId).toBe("");
    expect(placeOf(app)).toEqual(factPlace(T, "fact_9"));
    app.toSection("facts");
    expect(placeOf(app)).toEqual({
      kind: "section",
      targetId: T,
      section: "facts",
    });
  });
});

describe("the open goal-agent session on the Chat tab (slice 6a)", () => {
  test("travels in the query, round trips, and is dropped on every other tab", () => {
    const path = "/t/acme/goals/goal_1/chat?session=gas_9";
    expect(parsePath(path)).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "chat",
      session: "gas_9",
    });
    expect(pathOf(parsePath(path))).toBe(path);
    expect(parsePath("/t/acme/goals/goal_1/intents?session=gas_9")).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "intents",
    });
  });

  test("the Planner tab's open round is in its address, and only there (round plannerdrop)", () => {
    const path = "/t/acme/goals/goal_1/planner?round=rnd_9";
    expect(parsePath(path)).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "planner",
      round: "rnd_9",
    });
    expect(pathOf(parsePath(path))).toBe(path);
    expect(parsePath("/t/acme/goals/goal_1/intents?round=rnd_9")).toEqual({
      kind: "goal",
      targetId: "acme",
      goalId: "goal_1",
      tab: "intents",
    });
    expect(
      historyWrite(
        { pathname: "/t/acme/goals/goal_1/planner", search: "?round=rnd_9" },
        "/t/acme/goals/goal_1/planner?round=rnd_8",
      ),
    ).toBe("replace");
  });

  test("switching sessions replaces the entry rather than adding one", () => {
    expect(
      historyWrite(
        { pathname: "/t/acme/goals/goal_1/chat", search: "?session=goal_1" },
        "/t/acme/goals/goal_1/chat?session=gas_2",
      ),
    ).toBe("replace");
  });
});

describe("a finding's revision in the address (findings loop F6a)", () => {
  test("a revision that is not a whole number from 1 is the finding as it is", () => {
    for (const asked of ["0", "-1", "x", "1.5", ""])
      expect(parsePath(`/t/acme-corp/findings/F-6?revision=${asked}`)).toEqual({
        kind: "finding",
        targetId: T,
        findingId: "F-6",
      });
  });
});

describe("the Observations page and the Event log in the URL (round obev)", () => {
  test("a default is never written, and nonsense reads as the default", () => {
    expect(
      parsePath(
        "/t/acme-corp/observations?page=1&size=25&outcome=maybe&page=x",
      ),
    ).toEqual({ kind: "observations", targetId: T });
    expect(parsePath("/t/acme-corp/events?size=50&kinds=nope&page=0")).toEqual({
      kind: "events",
      targetId: T,
    });
    // Every group checked is all kinds, as none is.
    expect(
      parsePath(
        "/t/acme-corp/events?kinds=goals,planner,intents,attempts,observations,triage,findings,facts,assets,scope,other",
      ),
    ).toEqual({ kind: "events", targetId: T });
  });

  test("the groups are read in menu order, unknown ones dropped", () => {
    expect(parsePath("/t/acme-corp/events?kinds=scope,bogus,goals")).toEqual({
      kind: "events",
      targetId: T,
      groups: ["goals", "scope"],
    });
  });
});
