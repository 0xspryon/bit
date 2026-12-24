/**
 * The section crumb in the title bar (UAT item 19): on a page below a section's own it is two
 * controls, the section's name (a link back to it) and an arrow that opens the list of
 * sections, whatever the rail is doing. On a section's own page there is nothing to go back
 * to: with the rail hidden the whole crumb opens the list, with it showing there is none.
 */
import { afterEach, expect, test } from "bun:test";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, ok } from "../fakeServer";
import { click, clickOn, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const showAt = async (path: string): Promise<App> => {
  const fake = new FakeServer();
  fake.onGoals = () =>
    ok({ goals: [goalView({ goalId: "goal_1", status: "running" })] });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  await applyPlace(app, parsePath(path));
  await settle();
  mounted = mountInto(TitleBar, { app });
  await settle();
  return app;
};
const here = (app: App): string => pathOf(placeOf(app));
const way = () => document.querySelector("a.crumb-way");
const arrow = () =>
  document.querySelector<HTMLButtonElement>(
    '.crumbs button[aria-label="Switch section"]',
  );
const options = (): string[] =>
  [
    ...document.querySelectorAll(
      '[role=dialog][aria-label="Switch section"] .option-name',
    ),
  ].map((each) => each.textContent?.trim() ?? "");
const GOAL = "/t/acme-corp/goals/goal_1/chat";

for (const hidden of [false, true])
  test(`on a goal's page, rail ${hidden ? "hidden" : "showing"}: the name goes back, the arrow opens the list`, async () => {
    const app = await showAt(GOAL);
    app.drawerHidden = hidden;
    await settle();
    expect(way()?.textContent).toBe("Goals");

    // The arrow: the list, and nowhere else.
    arrow()!.focus();
    click(arrow()!);
    await settle();
    expect(here(app)).toBe(GOAL);
    expect(arrow()?.getAttribute("aria-expanded")).toBe("true");
    expect(options()).toContain("Findings");
    press("Escape");
    await settle();
    expect(options()).toEqual([]);
    expect(document.activeElement === arrow()).toBe(true);

    // The name: a real link; a click with Ctrl is the browser's. It closes an open list.
    expect(clickOn(way()!, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(here(app)).toBe(GOAL);
    const href = way()!.getAttribute("href");
    click(arrow()!);
    await settle();
    expect(clickOn(way()!).defaultPrevented).toBe(true);
    await settle();
    expect(here(app)).toBe(href!);
    expect(app.openGoalId).toBe("");
    expect(options()).toEqual([]);
  });

test("a pick from the arrow's list goes to that section", async () => {
  const app = await showAt(GOAL);
  click(arrow()!);
  await settle();
  click(
    [
      ...document.querySelectorAll(
        '[role=dialog][aria-label="Switch section"] button.option',
      ),
    ].find((each) => each.textContent?.includes("Findings"))!,
  );
  await settle();
  expect(here(app)).toBe("/t/acme-corp/findings");
});

test("on a section's own page: one button for the list with the rail hidden, none with it showing", async () => {
  const app = await showAt("/t/acme-corp/findings");
  expect(document.querySelectorAll(".crumbs > .crumb-picker").length).toBe(1);
  app.drawerHidden = true;
  await settle();
  expect(way()).toBeNull();
  expect(arrow()).toBeNull();
  const whole = document.querySelectorAll(".crumbs button.crumb")[1]!;
  expect(whole.textContent?.trim()).toBe("Findings");
  click(whole);
  await settle();
  expect(options()).toContain("Goals");
});

test("Settings: its name goes to the page it opens on, where it is one button", async () => {
  const app = await showAt("/t/acme-corp/settings/agents");
  expect(way()?.getAttribute("href")).toBe(
    "/t/acme-corp/settings/goal-defaults",
  );
  click(way()!);
  await settle();
  expect(here(app)).toBe("/t/acme-corp/settings/goal-defaults");
  expect(way()).toBeNull();
});
