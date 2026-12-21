/**
 * The Event log (A18, round obev), mounted against a real `App` over the hand-written
 * control plane: rows in the server's order under a day line, short labels with the raw
 * kind as the tooltip, two chips and +N, the row expanding in place, the burst, the Kind
 * multi-select and search reaching the server, the empty and no-match states, and new
 * events waiting behind the pill without moving page 1. Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { EventRowView, EventsView } from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import EventLog from "../../src/lib/screens/EventLog.svelte";
import { pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, liveCursor, liveItem } from "../fakeServer";

import { click, mountInto, press, settle, type Mounted } from "./dom";

const NOW = Date.now();

const event = (
  sequence: number,
  over: Partial<EventRowView> = {},
): EventRowView => ({
  eventId: `evt_${String(sequence)}`,
  sequence,
  kind: "goal.resumed",
  recordedAt: NOW - (100 - sequence) * 1_000,
  cause: { kind: "operator" },
  about: {
    goal: { goalId: "goal_1", title: "IDOR across customers" },
    intent: null,
    attempt: null,
    observation: null,
  },
  chips: ["paused → running"],
  pairs: [
    { key: "from", value: "paused" },
    { key: "to", value: "running" },
  ],
  ...over,
});

const ROUND = { kind: "round" as const, roundId: "rnd_12", roundNumber: 12 };

const EVENTS: readonly EventRowView[] = [
  event(60, {
    kind: "observation.recorded",
    cause: {
      kind: "attempt",
      attemptId: "att_1a298dd0c4",
      definitionId: "pentester",
    },
    about: {
      goal: { goalId: "goal_1", title: "IDOR across customers" },
      intent: { intentId: "int_1", question: "Can B read A's order?" },
      attempt: { attemptId: "att_1a298dd0c4", definitionId: "pentester" },
      observation: { observationId: "obs_148", sequence: 148 },
    },
    chips: ["negative"],
  }),
  event(59, {
    kind: "plan.round.settled",
    cause: ROUND,
    chips: ["settled", "actionable", "nothing new", "extra"],
  }),
  event(58, { kind: "intent.added", cause: ROUND, chips: ["exploration"] }),
  event(57, { kind: "intent.added", cause: ROUND, chips: ["finding"] }),
  event(56, { kind: "plan.round.started", cause: ROUND, chips: ["budget 5"] }),
  event(55),
];

const view = (
  events: readonly EventRowView[],
  over: Partial<EventsView> = {},
): EventsView => ({
  events,
  total: events.length,
  all: events.length,
  page: 1,
  pageSize: 50,
  ...over,
});

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const show = async (arrange: (fake: FakeServer) => void = () => {}) => {
  const fake = new FakeServer();
  fake.eventsPage = view(EVENTS);
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.toSection("events");
  await settle();
  mounted = mountInto(EventLog, { app });
  await settle();
  return { app, fake, clock };
};

const text = (selector: string): string =>
  document.querySelector(selector)?.textContent?.replace(/\s+/gu, " ").trim() ??
  "";
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map(
    (node) => node.textContent?.replace(/\s+/gu, " ").trim() ?? "",
  );
const lastQuery = (fake: FakeServer) =>
  fake.calls.filter((call) => call.method === "events").at(-1)?.args[2] as
    Record<string, unknown> | undefined;

describe("the rows", () => {
  test("newest first under a day line, a short label with the raw kind as its tooltip", async () => {
    await show();
    expect(all("[data-day]")[0]).toMatch(/^Today · /u);
    expect(all("[data-event] .label")).toEqual([
      "Observation recorded",
      "Planner round settled",
      "Intent added",
      "Intent added",
      "Planner round started",
      "Goal resumed",
    ]);
    expect(
      document
        .querySelector('[data-event="evt_60"] .label')
        ?.getAttribute("title"),
    ).toBe("observation.recorded");
    expect(text("[data-count]")).toBe("6 events");
  });

  test("who caused it, what it is about, and two chips with +N for the rest", async () => {
    await show();
    expect(text('[data-event="evt_60"] .cause')).toBe(
      "pentester · att_1a298dd0…",
    );
    // An observation's event names its goal, attempt and observation; not its intent.
    expect(all('[data-event="evt_60"] .about a')).toEqual([
      "IDOR across customers",
      "att_1a298dd0…",
      "#148",
    ]);
    expect(all('[data-event="evt_59"] .chip')).toEqual([
      "settled",
      "actionable",
      "+2",
    ]);
    expect(text('[data-event="evt_56"] .chips')).toBe("budget 5");
    expect(text('[data-event="evt_55"] .cause')).toBe("You");
  });

  test("a burst of one round's rows names the round once", async () => {
    await show();
    expect(all("[data-event] .cause").slice(1, 5)).toEqual([
      "Planner round 12",
      "",
      "",
      "",
    ]);
    expect(
      document.querySelector('[data-event="evt_59"]')?.className,
    ).toContain("first");
    expect(
      document.querySelector('[data-event="evt_56"]')?.className,
    ).toContain("last");
  });

  test("a row expands in place with its pairs, never JSON; one at a time; Esc closes it", async () => {
    await show();
    click(document.querySelector('[data-event="evt_55"]') as Element);
    await settle();
    expect(text('[data-expanded="evt_55"] .raw')).toBe("goal.resumed");
    expect(all('[data-expanded="evt_55"] dt')).toEqual(["from", "to"]);
    expect(text('[data-expanded="evt_55"]')).not.toContain("{");
    click(document.querySelector('[data-event="evt_60"]') as Element);
    await settle();
    expect(document.querySelector('[data-expanded="evt_55"]')).toBeNull();
    expect(document.querySelector('[data-expanded="evt_60"]')).not.toBeNull();
    (document.body as HTMLElement).focus();
    press("Escape");
    await settle();
    expect(document.querySelector("[data-expanded]")).toBeNull();
  });
});

describe("the filters run on the server", () => {
  test("the Kind multi-select and the search reach the read, back on page 1, and go in the URL", async () => {
    const { app, fake } = await show();
    app.eventLog.setPage(2);
    await settle();
    click(document.querySelector("[data-kind-button]") as Element);
    await settle();
    expect(all("[role=option]")).toEqual([
      "Goals",
      "Planner",
      "Intents",
      "Attempts",
      "Observations",
      "Triage",
      "Findings",
      "Facts & constraints",
      "Assets",
      "Scope",
      "Other",
    ]);
    click(document.querySelector('[data-group="planner"]') as Element);
    await settle();
    click(document.querySelector('[data-group="attempts"]') as Element);
    await settle();
    // A plain copy: the page passes its state's array.
    expect([...((lastQuery(fake)?.groups as string[]) ?? [])]).toEqual([
      "planner",
      "attempts",
    ]);
    expect(lastQuery(fake)?.page).toBe(1);
    expect(text("[data-kind-button]")).toBe("Kind Planner, Attempts");
    click(document.querySelector('[data-group="triage"]') as Element);
    await settle();
    expect(text("[data-kind-button]")).toBe("Kind 3 kinds");

    const input = document.querySelector<HTMLInputElement>(".search input");
    input!.value = "refund";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    expect(lastQuery(fake)).toMatchObject({ q: "refund" });
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/events?q=refund&kinds=planner%2Cattempts%2Ctriage",
    );
  });

  test("the empty target, and nothing that matches", async () => {
    const { app, fake } = await show((fake) => {
      fake.eventsPage = view([], { total: 0, all: 0 });
    });
    expect(text("[data-empty] h2")).toBe("No events yet");
    fake.eventsPage = view([], { total: 0, all: 1284 });
    app.eventLog.setFilters({ q: "refund", groups: ["triage"] });
    await settle();
    expect(text("[data-no-match] p")).toBe(
      "Nothing in Triage matches “refund”.",
    );
    expect(text("[data-count]")).toBe("0 events");
    expect(document.querySelector(".pager")).toBeNull();
  });
});

describe("new events while the page is open", () => {
  test("page 1 does not move; the pill counts them; clicking it shows them on top with a dot", async () => {
    const { fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = all("[data-event] .label");

    fake.eventsPage = view([
      event(62, { kind: "attempt.started", cause: { kind: "bit" }, chips: [] }),
      event(61, { kind: "intent.approved", chips: [] }),
      ...EVENTS,
    ]);
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 61, kind: "record.other" }),
    );
    fake.watch.send(
      liveItem({ id: "record:e2", sequence: 62, kind: "run.started" }),
    );
    await settle();
    const timers = clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS);
    expect(timers).toHaveLength(1);
    timers[0]?.fire();
    await settle();

    // The rows being read stay put.
    expect(all("[data-event] .label")).toEqual(before);
    expect(text("[data-new-events]")).toBe("2 new events");

    click(document.querySelector("[data-new-events]") as Element);
    await settle();
    expect(all("[data-event] .label").slice(0, 2)).toEqual([
      "Attempt started",
      "Intent approved",
    ]);
    expect(
      [...document.querySelectorAll("[data-fresh]")].map(
        (dot) => dot.closest("[data-event]")?.getAttribute("data-event") ?? "",
      ),
    ).toEqual(["evt_62", "evt_61"]);
    expect(document.querySelector("[data-new-events]")).toBeNull();
  });
});
