/**
 * The breadcrumb at tablet width (Follow-ups T, C): under 1280 px every crumb but the last
 * two is drawn as "…" and keeps its own control and tooltip; from 1280 px the row is as it
 * was.
 *
 * happy-dom does no layout, so what is asserted is the rule, not the geometry: the
 * TitleBar's and CrumbPicker's own CSS, compiled and applied, matched against a deep page
 * (an attempt's transcript: target › Goals › goal › Intents › intent › Attempt 1) at a
 * given window width. The pixels — no overlap and no sideways scroll at 768 and 1024 — are
 * measured in a browser (`bit_evidence/fut/`).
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

/** Each crumb in the row, in order, separators left out: its words and whether it is "…". */
const crumbs = () => {
  const row = document.querySelector("header.titlebar nav.crumbs");
  if (row === null) throw new Error("no crumb row");
  // A separator is an icon, an `svg`: its `class` does not reach it in this suite
  // (`installIcons`), so it is told by its tag.
  return [...row.children]
    .filter((each) => each.tagName.toLowerCase() !== "svg")
    .map((each) => {
      const face = each.classList.contains("crumb-picker")
        ? (each.querySelector(":scope > button.crumb") ?? each)
        : each;
      return {
        words: (each.textContent ?? "").replace(/\s+/g, " ").trim(),
        title: face.getAttribute("title") ?? "",
        collapsed: getComputedStyle(face).fontSize === "0px",
        control: face.tagName.toLowerCase(),
        drawn: drawnWords(face),
      };
    });
};

/**
 * The words a crumb draws besides a collapsed one's "…" (its `::before`), by the rule that
 * hides each kind (er; R1-N2's mutant mC put a picker's badge and name beside the "…"):
 *
 * - a plain crumb's words are its own text, at its own font size — 0 when collapsed;
 * - a picker crumb's content (badge, name, caret) is hidden by a visually-hidden clip on
 *   each child, since the badge sets its own font and would draw at any parent size. Every
 *   child without that clip counts as drawn. Layout is not computed in this suite, and the
 *   badge's `calc()` font is not resolved, so the clip is what is checked, not a size.
 */
const drawnWords = (face: Element): string => {
  if (!face.matches("button.crumb")) {
    return getComputedStyle(face).fontSize === "0px"
      ? ""
      : (face.textContent ?? "").replace(/\s+/g, " ").trim();
  }
  return [...face.children]
    .filter((child) => getComputedStyle(child).clipPath !== "inset(50%)")
    .map((child) =>
      child.tagName.toLowerCase() === "svg"
        ? "[caret]"
        : (child.textContent ?? "").trim(),
    )
    .join(" ")
    .trim();
};

describe("the breadcrumb at tablet width (Follow-ups T, C)", () => {
  test("at 768 and 1024 only the last two crumbs are whole; each earlier one is '…' and keeps its control and its name", async () => {
    await applyCss("TitleBar.svelte");
    await applyCss("CrumbPicker.svelte");
    // The target crumb's badge sets its own font: what a dropped clip would draw.
    await applyCss("Badge.svelte");
    await attemptPage();
    for (const width of [768, 1024]) {
      atWidth(width);
      const row = crumbs();
      // target › Goals › goal › Intents › intent › Attempt 1.
      expect(row.length).toBe(6);
      expect(row.map((each) => each.collapsed)).toEqual([
        true,
        true,
        true,
        true,
        false,
        false,
      ]);
      // Still the same controls, so a tap does what it did; each names itself.
      for (const each of row.slice(0, 4)) {
        expect(each.control).toBe("button");
        expect(each.title).not.toBe("");
        // And draws nothing but its "…": no name or badge beside it.
        expect(each.drawn).toBe("");
      }
      expect(row[3]?.title).toBe("Intents");
      expect(row[4]?.words).toBe(QUESTION);
      // A whole crumb draws its words: the check above sees text when there is some.
      expect(row[4]?.drawn).toBe(QUESTION);
      expect(row[5]?.words).toBe("Attempt 1");
    }
  });

  test("from 1280 every crumb is whole, as before", async () => {
    await applyCss("TitleBar.svelte");
    await applyCss("CrumbPicker.svelte");
    await attemptPage();
    atWidth(1280);
    expect(crumbs().map((each) => each.collapsed)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
