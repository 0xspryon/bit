/**
 * An observation's own page (A19, round obspage), mounted in the target's shell against a
 * real `App` over the hand-written control plane: the way there from the panel and back to
 * the list as it was, the record laid out in full, the cited requests (the two-line cut, the
 * copying), what the operator can do per triage state, a missing record and a failed read,
 * and the live record: what the operator typed or folded outlives an update, and a gap in
 * the feed is made good. Asserted on strings, never on nodes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  CONNECTION_WITHDRAWN_HEADLINE,
  type StoredCitedRequest,
  type TargetObservationDetail,
  type TargetObservationRow,
} from "@bit/contracts";

import { App, OBSERVATIONS_REFRESH_MS } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  liveCursor,
  liveItem,
  triageView,
  unreachable,
} from "../fakeServer";
import { ROWS, caseBased, detailOf, page } from "../observationFixtures";

import { click, clickOn, mountInto, settle, type Mounted } from "./dom";

const NEGATIVE = ROWS[0]!;
const VALID = ROWS[1]!;
const INCONCLUSIVE = ROWS[2]!;
const PENDING = ROWS[3]!;
const DISMISSED = ROWS[4]!;

const pendingDetail = (
  over: Partial<Parameters<typeof triageView>[0]> = {},
): TargetObservationDetail =>
  detailOf(PENDING, {
    triage: triageView({
      triageId: "tri_145",
      observationId: PENDING.observationId,
      testedClaim: PENDING.testedClaim,
      cause: "triager_failed",
      ...over,
    }),
  });

const withRequests = (
  of: TargetObservationRow,
  requests: readonly StoredCitedRequest[],
): TargetObservationDetail => {
  const detail = detailOf(of);
  return { ...detail, observation: { ...detail.observation, requests } };
};
const bare = (from: number, count: number, kind: "sent" | "referenced") =>
  Array.from({ length: count }, (_, index) => ({
    caidoId: String(from + index),
    kind,
    whyNotReplayed: null,
  }));

let mounted: Mounted[] = [];
let copied: string[] = [];
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const offsetTop = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetTop",
);
beforeEach(() => {
  copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (words: string) => {
        copied.push(words);
        return Promise.resolve();
      },
    },
  });
});
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
  if (clipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
  else Object.defineProperty(navigator, "clipboard", clipboard);
  if (offsetTop === undefined)
    Reflect.deleteProperty(HTMLElement.prototype, "offsetTop");
  else Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTop);
});

/** happy-dom lays nothing out: this many ids to a line of 24 px. */
const idsPerLine = (count: number): void => {
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      const siblings = [...(this.parentElement?.children ?? [])];
      return Math.floor(siblings.indexOf(this) / count) * 24;
    },
  });
};

/** The app at an address, as a cold load or a second tab opens it. */
const showAt = async (path: string, arrange: (fake: FakeServer) => void) => {
  const fake = new FakeServer();
  fake.observationsPage = page(ROWS);
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  await applyPlace(app, parsePath(path));
  await settle();
  mounted = [mountInto(TitleBar, { app }), mountInto(Target, { app })];
  await settle();
  return { app, fake, clock };
};
const showPage = (detail: TargetObservationDetail) =>
  showAt(`/t/acme-corp/observations/${detail.row.observationId}`, (fake) => {
    fake.observationDetails.set(detail.row.observationId, detail);
  });

const flat = (node: Element): string =>
  node.textContent?.replace(/\s+/gu, " ").trim() ?? "";
const text = (selector: string): string => {
  const node = document.querySelector(selector);
  return node === null ? "" : flat(node);
};
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map(flat);
const has = (selector: string): boolean =>
  document.querySelector(selector) !== null;
const press = async (selector: string, words?: string): Promise<void> => {
  const node = [...document.querySelectorAll(selector)].find(
    (each) => words === undefined || flat(each) === words,
  );
  if (node === undefined) throw new Error(`no ${selector} ${words ?? ""}`);
  click(node);
  await settle();
};
const here = (app: App): string => pathOf(placeOf(app));
const CARD = ".page .triage-card";
const CRUMB = ".crumbs a.crumb-way";

describe("the way there and back", () => {
  test("Open as page in the panel is a real link between Copy link and Close; it opens the page, crumb and all", async () => {
    const { app } = await showAt(
      "/t/acme-corp/observations?outcome=positive&o=obs_145",
      (fake) => {
        fake.observationDetails.set("obs_145", pendingDetail());
      },
    );
    const top = [...document.querySelectorAll(".panel button, .panel a")].slice(
      0,
      3,
    );
    expect(top.map((node) => node.getAttribute("aria-label"))).toEqual([
      "Copy link to this observation",
      "Open as page",
      "Close",
    ]);
    const link = document.querySelector(".panel [aria-label='Open as page']")!;
    expect(link.getAttribute("href")).toBe("/t/acme-corp/observations/obs_145");
    // A middle click and a click with Ctrl are the browser's: a second tab.
    expect(clickOn(link, { ctrlKey: true }).defaultPrevented).toBe(false);
    await settle();
    expect(has(".panel")).toBe(true);

    await press(".panel [aria-label='Open as page']");
    expect(here(app)).toBe("/t/acme-corp/observations/obs_145");
    expect(has(".panel")).toBe(false);
    expect(text("h1")).toBe("Claim 145.");
    expect(text(".crumb-leaf")).toBe("#145");
  });

  test("the Observations crumb goes to the list with its filters and page, nothing open, on the row it came from; a real link, with the rail closed too", async () => {
    const { app } = await showAt(
      "/t/acme-corp/observations?q=refund&outcome=positive&page=2&o=obs_145",
      (fake) => {
        fake.observationDetails.set("obs_145", pendingDetail());
        // The server says which page it read.
        fake.observationsPage = page(ROWS, { page: 2, total: 31 });
      },
    );
    await press(".panel [aria-label='Open as page']");
    const list = "/t/acme-corp/observations?q=refund&outcome=positive&page=2";
    // The page has no back link of its own.
    expect(all(".page a, .page button")).not.toContain("Observations");
    app.drawerHidden = true;
    await settle();
    const crumb = document.querySelector(CRUMB)!;
    expect([flat(crumb), crumb.getAttribute("href")]).toEqual([
      "Observations",
      list,
    ]);
    expect(clickOn(crumb, { ctrlKey: true }).defaultPrevented).toBe(false);
    await settle();
    expect(here(app)).toBe("/t/acme-corp/observations/obs_145");
    await press(CRUMB);
    expect(here(app)).toBe(list);
    expect(text("h1")).toBe("Observations");
    expect(has(".panel")).toBe(false);
    expect(document.activeElement?.getAttribute("data-observation")).toBe(
      "obs_145",
    );
  });

  test("a slow read of one observation never lands on another's page", async () => {
    let answerSlow = (): void => {};
    const { app } = await showAt(
      "/t/acme-corp/observations/obs_148",
      (server) => {
        server.observationDetails.set("obs_148", detailOf(NEGATIVE));
        server.observationDetails.set("obs_147", detailOf(VALID));
        answerSlow = server.holdOne("observation");
      },
    );
    expect(has("[data-part='loading']")).toBe(true);
    app.observations.openPage("obs_147");
    await settle();
    expect(text("h1")).toBe("Claim 147.");
    answerSlow();
    await settle();
    expect(text("h1")).toBe("Claim 147.");
    expect(text(".crumb-leaf")).toBe("#147");
  });

  test("Back is the list with its panel, Forward the page again; the rail's Observations is the list", async () => {
    const { app } = await showPage(pendingDetail());
    await applyPlace(
      app,
      parsePath("/t/acme-corp/observations?outcome=positive&o=obs_145"),
    );
    await settle();
    expect(text(".panel h2")).toBe("Claim 145.");
    await applyPlace(app, parsePath("/t/acme-corp/observations/obs_145"));
    await settle();
    expect(has(".panel")).toBe(false);
    expect(text("h1")).toBe("Claim 145.");
    app.toSection("observations");
    await settle();
    expect(here(app)).toBe("/t/acme-corp/observations?outcome=positive");
    expect(has("[data-observation='obs_145']")).toBe(true);
  });

  test("a cold load reads the record itself, and the Observations crumb leads to the list", async () => {
    const { app } = await showPage(detailOf(NEGATIVE));
    expect(here(app)).toBe("/t/acme-corp/observations/obs_148");
    expect(text("h1")).toBe("Claim 148.");
    await press(CRUMB);
    expect(here(app)).toBe("/t/acme-corp/observations");
    expect(all(".row .seq")[0]).toBe("#148");
  });
});

describe("the record", () => {
  test("everything the panel shows, request ids in one form without a #", async () => {
    await showPage(detailOf(NEGATIVE));
    expect(text(".id-line .seq")).toBe("#148");
    expect(text("p.result")).toBe("Result 148.");
    expect(all(".page h3")).toEqual([
      "Interpretation",
      "Limitations",
      "Untested dimensions",
      "Cited requests 2",
      "Placed on",
      "Assets 1",
      "Links",
      "The test · case-based",
    ]);
    expect(text('[data-case="C2"] .case-head')).toBe(
      "C2 Another customer reads it 1 action · 2 requests",
    );
    expect(text('[data-case="C2"] .evidence')).toBe("Evidence 344 345");
    expect(all(".speaking li")).toEqual([
      "343 identifies cust_b sent",
      "331 referenced · not replayed · placed by customer A before the attempt",
    ]);
    await press("[aria-label='Copy link to this observation']");
    expect(copied[0]).toEndWith("/t/acme-corp/observations/obs_148");
  });

  test("a section with nothing in it is left out", async () => {
    const detail = detailOf(NEGATIVE, {
      placedOn: null,
      assets: [],
      dimensions: [],
      row: { ...NEGATIVE, goalId: null, goalTitle: null },
    });
    await showPage({
      ...detail,
      observation: {
        ...detail.observation,
        limitations: [],
        untestedDimensions: [],
        requests: [],
      },
    });
    expect(all(".page h3")).toEqual([
      "Interpretation",
      "The test · case-based",
    ]);
  });

  test("an inconclusive summary: why, no result line said so, and its conditions", async () => {
    const detail = detailOf(INCONCLUSIVE);
    const like = caseBased(INCONCLUSIVE);
    await showPage({
      ...detail,
      observation: {
        _tag: "summary",
        observationId: like.observationId,
        sequence: like.sequence,
        testedClaim: like.testedClaim,
        outcome: like.outcome,
        resultLine: like.resultLine,
        interpretation: like.interpretation,
        limitations: like.limitations,
        untestedDimensions: like.untestedDimensions,
        provenance: like.provenance,
        inconclusiveReason: "rate_limited",
        observedBehavior: "Every request after the tenth came back 429.",
        evidenceRefs: ["#351"],
        conditions: {
          endpoint: "/api/login",
          account: "customer.b@shop.test",
          clientIdentity: "browser profile B",
          method: "POST",
          configuration: "ten tries a minute",
          windowStart: INCONCLUSIVE.recordedAt - 120_000,
          windowEnd: INCONCLUSIVE.recordedAt - 60_000,
          requestCount: 12,
        },
      },
    });
    expect(text("p.reason")).toStartWith("Inconclusive · ");
    expect(text("p.result")).toBe("No result line");
    expect(all(".tested dd").filter((_, index) => index !== 5)).toEqual([
      "/api/login",
      "customer.b@shop.test",
      "browser profile B",
      "POST",
      "ten tries a minute",
      "12",
    ]);
    expect(text(".tested .prose")).toBe(
      "Every request after the tenth came back 429.",
    );
  });

  test("every case starts open and folds from its header", async () => {
    await showPage(detailOf(NEGATIVE));
    const body = () =>
      document
        .querySelector('[data-case="C2"] .case-body')
        ?.hasAttribute("hidden");
    expect(body()).toBe(false);
    await press('[data-case="C2"] .case-head');
    expect(body()).toBe(true);
    expect(
      document
        .querySelector('[data-case="C2"] .case-head')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    await press('[data-case="C2"] .case-head');
    expect(body()).toBe(false);
  });
});

describe("the cited requests", () => {
  const shownIds = (kind: string): number =>
    [
      ...document.querySelectorAll<HTMLElement>(
        `[data-kind="${kind}"] [data-request]`,
      ),
    ].filter((id) => id.style.visibility !== "hidden").length;
  const cut = (kind: string): string =>
    document.querySelector<HTMLElement>(`[data-kind="${kind}"] .cut`)?.style
      .maxHeight ?? "";

  test("the bare ids by kind, each group cut after two lines with Show all N; one that fits has none", async () => {
    idsPerLine(8);
    await showPage(
      withRequests(NEGATIVE, [
        ...bare(100, 20, "sent"),
        ...bare(300, 16, "referenced"),
      ]),
    );
    expect(all(".group > p")).toEqual(["Sent · 20", "Referenced · 16"]);
    expect([shownIds("sent"), cut("sent")]).toEqual([16, "48px"]);
    expect(all(".group .all")).toEqual(["Show all 20"]);
    await press(".group .all");
    expect([shownIds("sent"), cut("sent")]).toEqual([20, ""]);
    expect(all(".group .all")).toEqual(["Show fewer"]);
    await press(".group .all");
    expect(shownIds("sent")).toBe(16);
  });

  test("the cut is measured again when the page's width changes", async () => {
    const real = globalThis.ResizeObserver;
    const checks: (() => void)[] = [];
    globalThis.ResizeObserver = class {
      readonly #check: () => void;
      constructor(check: () => void) {
        this.#check = check;
      }
      observe(): void {
        checks.push(this.#check);
      }
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    try {
      idsPerLine(10);
      await showPage(withRequests(NEGATIVE, bare(100, 20, "sent")));
      expect(all(".group .all")).toEqual([]);
      idsPerLine(6);
      for (const check of checks) check();
      await settle();
      expect(all(".group .all")).toEqual(["Show all 20"]);
      expect(shownIds("sent")).toBe(12);
    } finally {
      globalThis.ResizeObserver = real;
    }
  });

  test("a click on an id copies it and says so; one button copies them all", async () => {
    await showPage(
      withRequests(NEGATIVE, [
        ...bare(100, 2, "sent"),
        { caidoId: "343", kind: "sent", whyNotReplayed: null, identifies: "b" },
      ]),
    );
    await press("[data-request='101']");
    expect(copied).toEqual(["101"]);
    expect(has("[data-request='101'] [data-said='copied']")).toBe(true);
    expect(all("[data-cited-requests] [role='status']")).toContain(
      "Copied 101",
    );
    await press("[aria-label='Copy all request ids']");
    expect(copied[1]).toBe("100, 101, 343");
  });
});

describe("the triage, per state", () => {
  test("pending: bit's card without the id, claim, result and requests; its three ways forward and Mark valid's confirm step", async () => {
    const { fake } = await showPage(pendingDetail());
    expect(text(`${CARD} .head`)).toBe(
      "Triage pending · holds this intent open Triager failed",
    );
    expect(has(`${CARD} .claim, ${CARD} .result, ${CARD} .cited`)).toBe(false);
    expect(all(`${CARD} button`)).toEqual([
      "Re-triage",
      "Mark valid",
      "Dismiss…",
    ]);
    await press(`${CARD} button`, "Mark valid");
    expect(fake.countOf("markTriageValid")).toBe(0);
    expect(text(`${CARD} .follows`)).toBe(
      "You are confirming this without the triager.",
    );
    // The answer is on the page at once, without waiting for the feed.
    fake.observationDetails.set(
      "obs_145",
      detailOf({
        ...PENDING,
        triage: {
          ...PENDING.triage!,
          status: "valid",
          cause: null,
          decidedBy: "operator",
        },
      }),
    );
    await press(`${CARD} button`, "Mark valid");
    expect(fake.countOf("markTriageValid")).toBe(1);
    expect(has(CARD)).toBe(false);
    expect(text(".page [data-triage-word]")).toBe("marked valid by you");
  });

  test("valid and contested, dismissed, and a negative: where it stands, and nothing to decide", async () => {
    await showPage(detailOf(VALID));
    expect(text(".page [data-triage-word]")).toBe("valid");
    expect(text(".page [data-contested]")).toBe(
      "Contested: you dismissed the result over 344.",
    );
    expect(has(CARD)).toBe(false);
    for (const each of mounted) each.destroy();

    await showPage(detailOf(DISMISSED));
    expect(text(".page [data-triage-word]")).toBe(
      "dismissed by you · The response is the caller's own profile.",
    );
    expect(has(CARD)).toBe(false);
    for (const each of mounted) each.destroy();

    await showPage(detailOf(NEGATIVE));
    expect(has("[data-triage-box]")).toBe(false);
  });
});

describe("no record", () => {
  test("a missing one says so, with one way back to the list", async () => {
    const { app } = await showAt("/t/acme-corp/observations/obs_9", () => {});
    expect(text("[data-part='missing'] h2")).toBe("No such observation");
    expect(text("[data-part='missing'] p")).toContain(
      "obs_9 is not an observation of this target.",
    );
    expect(text(".crumb-leaf")).toBe("Observation");
    // Nothing to head the page with: no empty band above the sentence.
    expect(has(".page header")).toBe(false);
    await press("[data-part='missing'] button");
    expect(here(app)).toBe("/t/acme-corp/observations");
  });

  test("a failed read says why, and Try again reads it", async () => {
    const { fake } = await showAt(
      "/t/acme-corp/observations/obs_148",
      (server) => {
        const answer = server.onObservation;
        server.observationDetails.set("obs_148", detailOf(NEGATIVE));
        let asked = 0;
        server.onObservation = (...args) =>
          ++asked === 1 ? unreachable("Failed to fetch") : answer(...args);
      },
    );
    expect(has("[data-part='failed'] [role='alert']")).toBe(true);
    await press("[data-part='failed'] button", "Try again");
    expect(text("h1")).toBe("Claim 148.");
    expect(fake.countOf("observation")).toBe(2);
  });
});

describe("live", () => {
  const REASON = `${CARD} textarea`;
  /** Dismiss… open with a reason half written, and the one case folded. */
  const halfDone = async () => {
    await press(`${CARD} button`, "Dismiss…");
    const box = document.querySelector<HTMLTextAreaElement>(REASON)!;
    box.value = "Not the own";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await press('[data-case="C2"] .case-head');
  };
  const stillHalfDone = () => {
    expect(document.querySelector<HTMLTextAreaElement>(REASON)?.value).toBe(
      "Not the own",
    );
    expect(has('[data-case="C2"] .case-body[hidden]')).toBe(true);
  };
  const dropAndCatchUp = async (
    fake: FakeServer,
    clock: FakeCountdown,
    meanwhile: () => void,
  ) => {
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    meanwhile();
    clock.fire();
    await settle();
    fake.watch.send(
      liveItem({ id: "record:t1", sequence: 1, kind: "triage.pending" }),
    );
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
  };

  test("a triage record re-reads the page; the reason being typed and the folded case stay", async () => {
    const { fake, clock } = await showPage(pendingDetail());
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await halfDone();
    fake.observationDetails.set(
      "obs_145",
      pendingDetail({ cause: "timed_out" }),
    );
    fake.watch.send(
      liveItem({ id: "record:t1", sequence: 1, kind: "triage.pending" }),
    );
    await settle();
    clock.live.find((armed) => armed.ms === OBSERVATIONS_REFRESH_MS)?.fire();
    await settle();
    expect(text(`${CARD} .cause`)).toBe("Timed out");
    stillHalfDone();
  });

  test("back after the feed broke, the open page is read again, with what was typed and folded", async () => {
    const { fake, clock } = await showPage(pendingDetail());
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await halfDone();
    await dropAndCatchUp(fake, clock, () => {
      fake.observationDetails.set(
        "obs_145",
        pendingDetail({ cause: "timed_out" }),
      );
    });
    expect(text(`${CARD} .cause`)).toBe("Timed out");
    stillHalfDone();
  });

  test("and the list, with the panel open over it", async () => {
    const { fake, clock } = await showAt(
      "/t/acme-corp/observations?o=obs_145",
      (server) => {
        server.observationDetails.set("obs_145", pendingDetail());
      },
    );
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await dropAndCatchUp(fake, clock, () => {
      fake.observationDetails.set(
        "obs_145",
        pendingDetail({ cause: "timed_out" }),
      );
      fake.observationsPage = page(ROWS.slice(1));
    });
    expect(all(".row .seq")[0]).toBe("#147");
    expect(text(".panel .triage-card .cause")).toBe("Timed out");
  });
});

describe("what it connects (round contexts3, A24 R11, R12)", () => {
  const PATH = "POST 127.0.0.1:4990/api/previews";
  const CONNECTS: TargetObservationDetail = detailOf(VALID, {
    connections: [
      {
        contextId: "ctx_print",
        name: "print room",
        shows: "impact",
        resource: "GET /tags/{id}",
        through: { path: PATH },
        withdrawnReason: null,
      },
      {
        contextId: "ctx_db",
        name: "database",
        shows: "suggests",
        resource: null,
        through: { contextId: "ctx_print", name: "print room" },
        withdrawnReason: null,
      },
      {
        contextId: "ctx_mail",
        name: "mail relay",
        shows: "not_reached",
        resource: null,
        through: { path: PATH },
        withdrawnReason: "It was a copy.",
      },
    ],
  });
  const SAID = [
    "Reached print room through POST /api/previews · showed impact · GET /tags/{id} Open in graph",
    "Suggests database through print room Open in graph",
    "Did not reach mail relay through POST /api/previews Withdrawn · by you: “It was a copy.” Open in graph",
  ];
  const hrefs = (): (string | null)[] =>
    [...document.querySelectorAll("[data-connection] a")].map((link) =>
      link.getAttribute("href"),
    );

  test("the page says it after the interpretation, each with its way to the graph", async () => {
    const { app } = await showPage(CONNECTS);
    expect(all(".concluded h3").at(-1)).toBe("What it connects");
    expect(all("[data-connection]")).toEqual(SAID);
    const goal = `/t/acme-corp/surface?goal=${VALID.goalId ?? ""}`;
    expect(hrefs()).toEqual([
      `${goal}&${new URLSearchParams({ node: PATH }).toString()}`,
      `${goal}&reached=ctx_print`,
      `${goal}&reached=ctx_db`,
      `${goal}&${new URLSearchParams({ node: PATH }).toString()}`,
      `${goal}&reached=ctx_mail`,
    ]);
    await press("[data-connection='ctx_db'] a", "Open in graph");
    await settle();
    expect(app.navItem).toBe("surface");
    expect(app.surfaceGraph.selectedReached).toBe("ctx_db");
  });

  test("the panel says the same under the result line", async () => {
    await showAt(
      `/t/acme-corp/observations?o=${VALID.observationId}`,
      (fake) => {
        fake.observationDetails.set(VALID.observationId, CONNECTS);
      },
    );
    expect(all(".panel .claim-block [data-connection]")).toEqual(SAID);
  });

  test("one that connects nothing says nothing", async () => {
    await showPage(detailOf(VALID));
    expect(all(".concluded h3")).not.toContain("What it connects");
    expect(has("[data-connection]")).toBe(false);
  });

  test("a withdrawal in another browser is on the open page, and after a gap too", async () => {
    const { fake, clock } = await showPage(CONNECTS);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const taken = (index: number, reason: string): void => {
      fake.observationDetails.set(VALID.observationId, {
        ...CONNECTS,
        connections: CONNECTS.connections.map((each, at) =>
          at === index ? { ...each, withdrawnReason: reason } : each,
        ),
      });
    };
    taken(0, "Taken back.");
    fake.watch.send(
      liveItem({
        id: "record:w1",
        sequence: 1,
        kind: "record.other",
        headline: CONNECTION_WITHDRAWN_HEADLINE,
      }),
    );
    await settle();
    for (const each of clock.live.filter(
      (one) => one.ms === OBSERVATIONS_REFRESH_MS,
    ))
      each.fire();
    await settle();
    expect(all("[data-connection='ctx_print'] .reason")).toEqual([
      "Withdrawn · by you: “Taken back.”",
    ]);
    fake.watch.close({ _tag: "ended" });
    await settle();
    taken(1, "While away.");
    clock.latest.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    await settle();
    await settle();
    expect(all("[data-connection='ctx_db'] .reason")).toEqual([
      "Withdrawn · by you: “While away.”",
    ]);
  });
});
