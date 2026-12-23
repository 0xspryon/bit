/**
 * What the Scope page's markup actually says.
 *
 * `scope.test.ts` covers the state machine; this covers the claims that are *about
 * rendered output* and cannot be checked any other way:
 *
 * - **Every entry spells out its reach.** An entry shown as bare `acme.test` is the
 *   silent-coverage anti-goal, and whether the sentence reaches the DOM is a fact about
 *   markup.
 * - **The preview panel shows the server's block verbatim.** The panel's whole purpose is
 *   to be the place an operator can trust, so "the bytes we were given are the bytes on
 *   screen" is worth asserting rather than assuming.
 *
 * The page lists no asset (round estate): what the Estate tab said of one — its scope
 * state in three sentences, where it came from, its Exclude and Include — is on the
 * Surface graph, and tested in `surfaceGraph.test.ts` and `dom/surfaceGraph.test.ts`.
 *
 * **It is server output, so no `$effect` runs**, and that is the limit `runes.ts` records.
 * Nothing here exercises a click: the handlers are plain methods on `App` and are tested
 * directly in `scope.test.ts`. What a click and a key *do* — the `×` opening a question,
 * Escape closing it, where focus lands afterwards — is `test/dom/`, which mounts the
 * screen in a DOM.
 *
 * The delete question's words are there too, not here. A dialog renders its panel only
 * once its layer is at the end of `<body>` (see `dialogLayer`), and the server never puts
 * it there: rendered here, an asked question is an empty layer, and "no dialog on screen"
 * would pass whether or not one had been asked.
 */
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";

import type { ScopeEntryView } from "@bit/contracts";

import Scope from "../src/lib/screens/Scope.svelte";
import { App } from "../src/lib/app.svelte";
import { FakeCountdown } from "./fakeCountdown";
import {
  FakeServer,
  emptyScope,
  ok,
  targetSummary,
  targetView,
} from "./fakeServer";

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

const TARGET = "acme-corp";

const entry = (
  over: Pick<ScopeEntryView, "effect" | "kind" | "value"> &
    Partial<ScopeEntryView>,
): ScopeEntryView => ({
  entryId: `ent_${over.value}`,
  source: "operator",
  note: null,
  createdAt: 1,
  ...over,
});

describe("the Scope page", () => {
  test("it is titled Scope, lists no asset, and points at the Surface graph for what was found", async () => {
    const fake = new FakeServer();
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget(TARGET);
    await settle();
    app.toSection("assets");
    await settle();
    const html = render(Scope, { props: { app } }).body;
    expect(html).toContain(">Scope</h1>");
    expect(html).toContain("What the hunt has found is on the Surface graph");
    // The Estate tab is gone, and with it the tab pair.
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain("Estate");
    expect(fake.countOf("assets")).toBe(0);
  });
});

describe("the assets no rule covers (estate fix 1, L5)", () => {
  const withUncovered = async (uncoveredAssets: number): Promise<string> => {
    const fake = new FakeServer();
    fake.onTarget = (_baseUrl, targetId) =>
      ok(
        targetView(targetSummary({ id: targetId, name: targetId }), {
          uncoveredAssets,
        }),
      );
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget(TARGET);
    await settle();
    app.toSection("assets");
    await settle();
    return render(Scope, { props: { app } }).body.replace(/\s+/gu, " ");
  };

  test("the badge's number in words, with a link to the graph filtered to them", async () => {
    const html = await withUncovered(19);
    expect(html).toContain("19 assets are not covered by any rule.");
    expect(html).toMatch(
      /<a href="\/t\/acme-corp\/surface\?q=scope(:|%3A)uncovered"[^>]*>Show them on the Surface graph<\/a>/u,
    );
    expect(await withUncovered(1)).toContain(
      "1 asset is not covered by any rule.",
    );
  });

  test("with every asset covered it says nothing", async () => {
    expect(await withUncovered(0)).not.toContain("covered by any rule");
  });
});

describe("the scope rules", () => {
  const scopeBody = async (
    arrange: (fake: FakeServer) => void,
    prepare: (app: App) => void = () => {},
  ): Promise<string> => {
    const fake = new FakeServer();
    arrange(fake);
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget(TARGET);
    await settle();
    app.toSection("assets");
    await settle();
    prepare(app);
    return render(Scope, { props: { app } }).body;
  };

  test("every entry spells out what it reaches, never bare text", async () => {
    const html = await scopeBody((fake) => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({ effect: "in", kind: "subtree", value: "acme.test" }),
              entry({ effect: "in", kind: "host", value: "app.partner.test" }),
              entry({ effect: "in", kind: "cidr", value: "203.0.113.0/24" }),
              entry({ effect: "out", kind: "host", value: "blog.acme.test" }),
            ],
            promptBlock: "[Authorized testing scope — highest priority]",
          }),
        );
    });

    /*
     * The anti-goal this answers: a row reading `acme.test` that means "and every
     * subdomain" without saying so is the misread the whole model exists to prevent.
     */
    expect(html).toContain("and every subdomain");
    expect(html).toContain("that host only");
    expect(html).toContain("every address in the block");
    // Both lists are present and labelled.
    expect(html).toContain("In scope");
    expect(html).toContain("Out of scope");
  });

  test("an imported entry is visibly imported", async () => {
    const html = await scopeBody((fake) => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({
                effect: "in",
                kind: "subtree",
                value: "acme.test",
                source: "imported",
                note: "listed under In scope on the programme page",
              }),
            ],
            promptBlock: "[Authorized testing scope — highest priority]",
          }),
        );
    });
    /*
     * "Read this list before you start" is only a real step if the rows that need reading
     * are the ones a machine wrote. An imported entry and a typed one are identical to
     * the matcher, so the screen is the only place the difference can show.
     */
    expect(html).toContain("Imported");
    expect(html).toContain("listed under In scope on the programme page");
  });

  test("a hand label is listed with what it reaches, and offers to withdraw it", async () => {
    /*
     * The whole "Set by hand" panel, which no test rendered: `hostLabels` and
     * `assetLabels` arrived as `[]` everywhere, so deleting the panel passed — and so did
     * swapping its two sentences, which would tell an operator that a host label reaches
     * one asset. That is precisely the hole D5 keyed labels by host to close.
     */
    const html = await scopeBody((fake) => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({ effect: "in", kind: "subtree", value: "acme.test" }),
            ],
            hostLabels: [
              {
                host: "legacy.acme.test",
                state: "out",
                reason: "retired last quarter",
                setBy: `${TARGET}/operator`,
                setAt: 2,
              },
            ],
            assetLabels: [
              {
                assetId: "a_metrics",
                identity: "GET https://app.acme.test:443/internal/metrics",
                state: "in",
                reason: null,
                setBy: `${TARGET}/operator`,
                setAt: 3,
              },
            ],
            promptBlock: "[Authorized testing scope — highest priority]",
          }),
        );
    });

    expect(html).toContain("Set by hand");
    expect(html).toContain("These beat the lists above");

    // Each value with the sentence beside it, as pairs, so the two reaches cannot be
    // swapped without failing: a host label covers the host's assets now and later, an
    // asset label covers the one row.
    const pairs = [
      ...html.matchAll(
        /<span class="entry-value mono [^"]*">([^<]+)<\/span> <span class="entry-covers [^"]*">([^<]+)<\/span>/g,
      ),
    ].map(
      (match) => [(match[1] ?? "").trim(), (match[2] ?? "").trim()] as const,
    );
    expect(pairs).toContainEqual([
      "legacy.acme.test",
      "excluded — every asset on that host, now and later",
    ]);
    expect(pairs).toContainEqual([
      "GET https://app.acme.test:443/internal/metrics",
      "in scope — that one asset",
    ]);

    // And each is withdrawable from here, named so the control cannot be aimed at the
    // wrong subject.
    expect(html).toContain('aria-label="Clear the label on legacy.acme.test"');
    expect(html).toContain(
      'aria-label="Clear the label on GET https://app.acme.test:443/internal/metrics"',
    );
  });

  test("the preview panel shows the server's block verbatim", async () => {
    const block = [
      "[Authorized testing scope — highest priority]",
      "In scope: acme.test and every subdomain;",
      "  x.labs.acme.test (that host only, set by hand)",
      "Explicitly OUT of scope: labs.acme.test and every subdomain",
      "",
      "Discovering a host outside the in-scope list does not grant authorization.",
      "Record it with record_asset and move on; do not derive intents for it.",
    ].join("\n");

    const html = await scopeBody(
      (fake) => {
        fake.onScope = () => ok(emptyScope({ promptBlock: block }));
      },
      (app) => {
        app.scopeBlockOpen = true;
      },
    );

    /*
     * Verbatim means verbatim: the whole block, as one string.
     *
     * This used to loop the non-empty lines and `toContain` each one trimmed, which
     * discarded the blank line, the indentation that marks a wrapped continuation, the
     * ordering and the adjacency — so a panel that reassembled the lines in another
     * order, or dropped the indent, passed. The panel is a bare `<pre>{block}</pre>` and
     * the fixture holds nothing HTML-escapable, so the stronger assertion was available
     * all along. This is the only place an operator can check what their list says
     * before an agent acts on it.
     */
    expect(html).toContain(block);
    // And the note that the planner's copy differs, which is the one thing a single
    // previewed block cannot show by itself.
    expect(html).toContain("A planner round gets the same block");
    expect(html).toContain(
      "An agent already running keeps the scope it was given",
    );
  });

  test("the lead does not claim that only the operator writes entries", async () => {
    const html = await scopeBody(() => {});
    // The importer writes entries, tagged `Imported`. "Only ever typed by you — nothing the
    // agent does writes here" was false the day it shipped alongside it, and an operator
    // who believed it would read an imported list as their own.
    expect(html).toContain(
      "These entries are only ever written with your say-so.",
    );
    expect(html).not.toContain("typed by you");
    expect(html).not.toContain("nothing the agent does writes here");
  });

  test("an empty scope says so plainly rather than promising nothing is authorized", async () => {
    const html = await scopeBody(
      () => {},
      (app) => {
        app.scopeBlockOpen = true;
      },
    );
    /*
     * A4's empty state. "In scope: (nothing)" is what the agent would otherwise be told,
     * and it reads as "you may touch nothing" — so the screen says what is true instead:
     * the hunt still records everything, and the agent is told nothing about the estate.
     */
    expect(html).toContain("No scope authored for this target");
    expect(html).toContain("not covered");
    expect(html).toContain("Add the first entry");
  });

  describe("what the agent is told is a button that opens a panel", () => {
    const block = "[Authorized testing scope — highest priority]";
    const arrange = (fake: FakeServer): void => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({ effect: "in", kind: "subtree", value: "acme.test" }),
            ],
            promptBlock: block,
          }),
        );
    };

    test("closed, the tab offers the button and does not print the block", async () => {
      const html = await scopeBody(arrange);
      expect(html).toContain("What the agent is told");
      expect(html).toMatch(/aria-expanded="false"/);
      // It used to take a column of its own, always. The block is the thing to check
      // before a hunt, not the thing to read on every visit.
      expect(html).not.toContain(block);
      expect(html).not.toContain('<aside class="detail"');
    });

    test("open, the panel holds the block and the button says so", async () => {
      const html = await scopeBody(arrange, (app) => {
        app.scopeBlockOpen = true;
      });
      expect(html).toMatch(/aria-expanded="true"/);
      const panel =
        /<aside class="detail[^"]*" aria-label="([^"]*)">(.*?)<\/aside>/s.exec(
          html,
        );
      expect(panel?.[1]).toBe("What the agent is told");
      expect(panel?.[2]).toContain(block);
    });
  });

  test("the Add form sits outside the scrolling lists, so it cannot scroll away", async () => {
    const html = await scopeBody((fake) => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({ effect: "in", kind: "subtree", value: "acme.test" }),
              entry({ effect: "out", kind: "host", value: "blog.acme.test" }),
            ],
            promptBlock: "[Authorized testing scope — highest priority]",
          }),
        );
    });
    const lists = html.search(/<div class="lists[ "]/);
    const form = html.search(/<form class="add[ "]/);
    expect(lists).toBeGreaterThan(-1);
    expect(form).toBeGreaterThan(lists);
    // Every `<div>` opened since the lists container began has been closed by the time
    // the form starts, so the form is its sibling and not its child. Inside it, the form
    // would scroll with the entries and a long list would push it out of view — the one
    // thing this layout exists to prevent. (CSS is not rendered here; the scrolling
    // itself is checked in a browser.)
    const between = html.slice(lists, form);
    const opened = (between.match(/<div[ >]/g) ?? []).length;
    const closed = (between.match(/<\/div>/g) ?? []).length;
    expect(closed).toBe(opened);
    // Both lists are inside it.
    expect(between).toContain("In scope");
    expect(between).toContain("Out of scope");
  });

  test("the add form offers the three reaches by name, not by jargon", async () => {
    // A scope with an entry: on an empty one A6 D1 keeps the bar behind "Add an entry by
    // hand" (dom/autoLoad.test.ts), and the form's words are the claim here.
    const html = await scopeBody((fake) => {
      fake.onScope = () =>
        ok(
          emptyScope({
            entries: [
              entry({ effect: "in", kind: "subtree", value: "acme.test" }),
            ],
          }),
        );
    });
    // The operator picks what the entry covers in words. `subtree` is our word, not
    // theirs, and a control labelled with it would be the silent-coverage problem moved
    // into the form.
    expect(html).toContain("Apex and subdomains");
    expect(html).toContain("Host only");
    expect(html).toContain("Address block");
  });
});
