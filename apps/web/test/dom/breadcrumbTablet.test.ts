/**
 * The breadcrumb at tablet width (er, D0; replaces Follow-ups T's "…" per crumb): under
 * 1280 px the row draws **one** "…" and then the last two crumbs, and the "…" opens a menu
 * of every crumb it stands for, by full name, each going where that crumb went. From
 * 1280 px the row is as it was and there is no "…".
 *
 * happy-dom does no layout, so what is asserted is the rule, not the geometry: the
 * TitleBar's and CrumbPicker's own CSS, compiled and applied, matched against a deep page
 * (an attempt's transcript: target › Goals › goal › Intents › intent › Attempt 1) at a
 * given window width. The pixels — no overlap and no sideways scroll at 768 and 1024 — are
 * measured in a browser (`bit_evidence/er/`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { compile } from "svelte/compiler";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  AT,
  attemptNarration,
  goalView,
  intentView,
  ok,
} from "../fakeServer";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  // Undone newest first: two widths in one test put back 768 last, not the suite's 1024,
  // and every later file then ran at 768 (the sub-agents chip went compact).
  for (const each of [...mounted].reverse()) each.destroy();
  mounted = [];
});

const QUESTION = "Does the login form trust the role field?";
const PAGE = "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/att_7";

/** A component's own CSS, compiled and applied: the DOM suite injects none. */
const applyCss = async (file: string): Promise<void> => {
  const path = new URL(`../../src/lib/components/${file}`, import.meta.url)
    .pathname;
  const { css } = compile(await Bun.file(path).text(), {
    filename: path,
    generate: "client",
    css: "external",
    dev: true,
  });
  const sheet = document.createElement("style");
  sheet.textContent = css?.code ?? "";
  document.head.append(sheet);
  mounted.push({ target: sheet, destroy: () => sheet.remove() });
};

/** happy-dom's own handle on the window: what a media query reads its width from. */
const viewport = (
  window as unknown as {
    readonly happyDOM: {
      setViewport: (size: { width: number; height: number }) => void;
    };
  }
).happyDOM;

/** The window at `width`, for the media query; put back after the test. */
const atWidth = (width: number): void => {
  const before = window.innerWidth;
  viewport.setViewport({ width, height: 900 });
  mounted.push({
    target: document.body,
    destroy: () => viewport.setViewport({ width: before, height: 768 }),
  });
};

const attemptPage = async (): Promise<App> => {
  const fake = new FakeServer();
  fake.onAttemptNarration = () =>
    ok(
      attemptNarration({
        attemptId: "att_7",
        goalId: "goal_1",
        intentId: "intent-1",
        source: "harness",
        ephemeral: true,
        note: "",
        items: [],
      }),
    );
  fake.onGoals = () =>
    ok({ goals: [goalView({ goalId: "goal_1", status: "running" })] });
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "intent-1",
          question: QUESTION,
          status: "claimed",
          attempts: 1,
          attemptList: [
            {
              attemptId: "att_7",
              number: 1,
              status: "succeeded",
              chainIndex: null,
              pill: { harness: null, model: "m", thinking: null },
              definitionId: "worker",
              harnessSessionId: "ses_1",
              startedAt: AT - 1_000,
              endedAt: AT,
              result: "negative",
              observationCount: 0,
              conditions: "",
              handoff: null,
              stop: null,
              failure: null,
              resumedFrom: null,
              startRefusal: null,
              steers: [],
              goalMessages: [],
              criticalRequests: [],
            },
          ],
        }),
      ],
    });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await applyPlace(app, parsePath(PAGE));
  await settle();
  await settle();
  return app;
};

const GOAL = "Find out whether the login limiter can be bypassed.";

const row = (): Element => {
  const found = document.querySelector("header.titlebar nav.crumbs");
  if (found === null) throw new Error("no crumb row");
  return found;
};

/** What an element draws: its text without the words kept for a screen reader only. */
const drawnText = (element: Element): string => {
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll(".visually-hidden"))
    hidden.remove();
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
};

/**
 * Each crumb the row draws, in order, separators left out: what it reads as. A crumb is not
 * drawn when it (or its own face) is `display: none`; one drawn at font size 0 is Follow-ups
 * T's collapsed crumb, which reads as its `::before` "…" — a happy-dom style cannot show a
 * pseudo-element's text, so that is told by the size.
 */
const drawnCrumbs = (): string[] =>
  // A separator is an icon, an `svg`: its `class` does not reach it in this suite
  // (`installIcons`), so it is told by its tag.
  [...row().children]
    .filter((each) => each.tagName.toLowerCase() !== "svg")
    .filter((each) => getComputedStyle(each).display !== "none")
    .map((each) => {
      const face = each.classList.contains("crumb-picker")
        ? (each.querySelector(":scope > button.crumb") ?? each)
        : each;
      if (getComputedStyle(face).display === "none") return null;
      return getComputedStyle(face).fontSize === "0px" ? "…" : drawnText(each);
    })
    .filter((each): each is string => each !== null);

/** The "…" control: the one button that opens the menu of folded crumbs. */
const moreButton = (): HTMLButtonElement => {
  const found = row().querySelector<HTMLButtonElement>(
    ":scope > .crumb-more button.crumb",
  );
  if (found === null) throw new Error("no '…' crumb");
  return found;
};

const menuEntries = (): HTMLButtonElement[] => [
  ...row().querySelectorAll<HTMLButtonElement>(
    ".crumb-more [role=dialog] button.option",
  ),
];

const tabletCss = async (): Promise<void> => {
  await applyCss("TitleBar.svelte");
  await applyCss("CrumbPicker.svelte");
  // The target crumb's badge sets its own font.
  await applyCss("Badge.svelte");
};

describe("the breadcrumb at tablet width (er, D0)", () => {
  test("at 768 and 1024 the row is one '…' and the last two crumbs", async () => {
    await tabletCss();
    await attemptPage();
    for (const width of [768, 1024]) {
      atWidth(width);
      const drawn = drawnCrumbs();
      // Exactly one "…": a second one (a crumb collapsed in place) fails here.
      expect(drawn.filter((each) => each.includes("…")).length).toBe(1);
      expect(drawn).toEqual(["…", QUESTION, "Attempt 1"]);
      // The "…" is a button, so a key opens it as a tap does, and its tooltip names what
      // it stands for.
      expect(moreButton().tagName.toLowerCase()).toBe("button");
      expect(moreButton().getAttribute("title")).toBe(
        `acme-corp › Goals › ${GOAL} › Intents`,
      );
    }
  });

  test("the '…' opens a menu of every folded crumb by its full name, focused on the first", async () => {
    await tabletCss();
    await attemptPage();
    atWidth(768);
    expect(menuEntries().length).toBe(0);
    moreButton().click();
    await settle();
    await settle();
    expect(moreButton().getAttribute("aria-expanded")).toBe("true");
    expect(
      menuEntries().map((entry) =>
        entry.querySelector(".option-name")?.textContent?.trim(),
      ),
    ).toEqual(["acme-corp", "Goals", GOAL, "Intents"]);
    // Keyboard: focus is on the first entry, and the arrow keys walk the rest.
    expect(document.activeElement === menuEntries()[0]).toBe(true);
    menuEntries()[0]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(document.activeElement === menuEntries()[1]).toBe(true);
    // Escape closes it.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(menuEntries().length).toBe(0);
  });

  test("each entry goes where its crumb went", async () => {
    await tabletCss();
    const entry = async (key: string): Promise<void> => {
      moreButton().click();
      await settle();
      const found = row().querySelector<HTMLButtonElement>(
        `.crumb-more button.option[data-crumb="${key}"]`,
      );
      if (found === null) throw new Error(`no '${key}' entry`);
      found.click();
      await settle();
      await settle();
      // The menu closes on a pick.
      expect(menuEntries().length).toBe(0);
    };

    let app = await attemptPage();
    atWidth(768);
    await entry("intents");
    expect(app.attemptPageOpen).toBe(false);
    expect(app.openGoalId).toBe("goal_1");
    expect(app.openGoalTab).toBe("intents");

    for (const each of [...mounted].reverse()) each.destroy();
    mounted = [];
    await tabletCss();
    app = await attemptPage();
    atWidth(768);
    await entry("goal");
    expect(app.attemptPageOpen).toBe(false);
    expect(app.openGoalId).toBe("goal_1");
    expect(app.openGoalTab).toBe("overview");

    for (const each of [...mounted].reverse()) each.destroy();
    mounted = [];
    await tabletCss();
    app = await attemptPage();
    atWidth(768);
    await entry("section");
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("");

    for (const each of [...mounted].reverse()) each.destroy();
    mounted = [];
    await tabletCss();
    app = await attemptPage();
    atWidth(768);
    await entry("target");
    expect(app.screen).toBe("target");
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("");
  });

  test("from 1280 every crumb is whole, as before, and there is no '…'", async () => {
    await tabletCss();
    await attemptPage();
    atWidth(1280);
    expect(drawnCrumbs()).toEqual([
      "A acme-corp",
      "Goals",
      GOAL,
      "Intents",
      QUESTION,
      "Attempt 1",
    ]);
  });
});
