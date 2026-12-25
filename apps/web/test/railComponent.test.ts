/**
 * What the rail inside an open target says it has counted.
 *
 * `App.navCount` is the only source of a number there, and it fell back to the figures in
 * `mock.ts` for every section nothing had read. So a target created a moment earlier, with
 * an empty database, showed `Findings 2`, `Evidence 9`, `Workers 2` and `Blockers 1` — in
 * the same rail as Goals, Observations and Assets, which had been read from that target's
 * own file. Invented numbers are not merely noise beside real ones: they are the reason
 * the real ones stop being believed.
 *
 * Rendered rather than asserted on `navCount`, because the badge is the claim: a count of
 * `undefined` must leave *nothing* on the row, and that is the component's decision.
 *
 * Server-rendered, so no `$effect` runs; the division is the one `scopeComponent.test.ts`
 * records.
 */
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";

import Sidebar from "../src/lib/components/Sidebar.svelte";
import { App } from "../src/lib/app.svelte";
import { FakeCountdown } from "./fakeCountdown";
import type { TargetCounts } from "@bit/contracts";

import { FakeServer, ok, targetSummary, targetView } from "./fakeServer";

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

/** The badge text on one rail row, or `undefined` when the row carries none. */
const badge = (html: string, item: string): string | undefined => {
  const row = new RegExp(
    `<button[^>]*data-item="${item}"[\\s\\S]*?</button>`,
  ).exec(html);
  if (row === null) throw new Error(`no rail row for '${item}'`);
  return /class="count[^"]*"[^>]*>([\s\S]*?)</.exec(row[0])?.[1]?.trim();
};

/** Signs in and opens a target whose database is empty, which is a new target. */
const railOfEmptyTarget = (): Promise<string> =>
  railOf({
    goals: 0,
    intents: 0,
    attempts: 0,
    observations: 0,
    assets: 0,
    events: 0,
  });

/** Signs in and opens a target with these counts. */
const railOf = async (counts: Partial<TargetCounts>): Promise<string> => {
  const fake = new FakeServer();
  const summary = targetSummary({ id: "fresh", name: "fresh" });
  fake.onTargets = () => ok([summary]);
  fake.onTarget = () => ok(targetView(summary, counts));
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("fresh");
  await settle();
  return render(Sidebar, { props: { app } }).body;
};

describe("the rail of a target with nothing in it", () => {
  test("shows the zeroes it read and no number at all for the rest", async () => {
    const html = await railOfEmptyTarget();

    // Read from this target's own file, and zero is a real answer.
    expect(badge(html, "goals")).toBe("0");
    expect(badge(html, "observations")).toBe("0");
    // The assets are the Surface graph's figure since the Estate tab moved there (round
    // estate), and the Scope row counts only what waits for the operator: nothing here.
    expect(badge(html, "surface")).toBe("0");
    expect(badge(html, "assets")).toBeUndefined();
    // And with nothing waiting the row claims nothing: no "not covered" in its name or title.
    const scope = /<button[^>]*data-item="assets"[\s\S]*?<\/button>/.exec(
      html,
    )?.[0];
    expect(scope).toContain("Scope");
    expect(scope).not.toContain("not covered");
    expect(scope).not.toContain("uncovered");

    // Nothing has counted these. The prototype's figures used to be shown here.
    expect(badge(html, "findings")).toBeUndefined();
    expect(badge(html, "needs-you")).toBeUndefined();
  });

  test("the Scope row counts the assets nothing covers, and says what the number is (round estate)", async () => {
    const html = await railOf({ assets: 41, uncoveredAssets: 3 });
    expect(badge(html, "surface")).toBe("41");
    expect(badge(html, "assets")).toBe("3");
    const row = /<button[^>]*data-item="assets"[\s\S]*?<\/button>/.exec(
      html,
    )?.[0];
    // Not a bare number: the row's name and its title both say "not covered".
    expect(row).toContain('aria-label="Scope, 3 not covered"');
    expect(row).toContain('title="3 assets not covered by any scope entry"');
    expect(row).toContain("count uncovered");
    // The graph's own count is an ordinary one.
    const graph = /<button[^>]*data-item="surface"[\s\S]*?<\/button>/.exec(
      html,
    )?.[0];
    expect(graph).not.toContain("uncovered");
  });

  test("one asset nothing covers is said in the singular", async () => {
    const html = await railOf({ assets: 5, uncoveredAssets: 1 });
    expect(html).toContain('title="1 asset not covered by any scope entry"');
  });

  test("has no Evidence and no Workers item (round obev)", async () => {
    const html = await railOfEmptyTarget();
    expect(html).not.toContain('data-item="evidence"');
    expect(html).not.toContain('data-item="workers"');
    expect(html).toContain('data-item="observations"');
    expect(html).toContain('data-item="events"');
  });
});
