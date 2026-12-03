/**
 * The planner's round list fits its column (surface tree ST3b-1, review 1 L3).
 *
 * The list column is `clamp(260px, 30%, 340px)` wide. A row's second line was a fixed
 * 140px strip beside words that never wrap, and "butler + 2 stages · 1 skipped" ran past
 * the column at 1024, 1280 and 1440px. The line now wraps and the strip gives way first.
 * Measured in a browser at each width; held here as strings from the component's style
 * block, because the server renderer leaves scoped CSS out and the DOM suite lays nothing
 * out — so nothing else would notice the two declarations going back.
 */
import { expect, test } from "bun:test";

const source = await Bun.file(
  new URL("../src/lib/components/PlannerTab.svelte", import.meta.url),
).text();
const css = /<style>([\s\S]*)<\/style>/.exec(source)?.[1] ?? "";

/** The declarations of the one rule whose selector is exactly `selector`. */
const rule = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(
    css,
  );
  if (found === null) throw new Error(`no rule '${selector}'`);
  return found[1] ?? "";
};

test("a round's strip line wraps, and the strip shrinks before the words leave the column", () => {
  const line = rule(".round-line");
  expect(line).toMatch(/flex-wrap:\s*wrap;/);
  expect(line).toMatch(/min-width:\s*0;/);
  const strip = rule(".strip");
  // Up to 140px as before, down to 56px; never a fixed width that the words must sit beside.
  expect(strip).toMatch(/flex:\s*1 1 56px;/);
  expect(strip).toMatch(/max-width:\s*140px;/);
  expect(strip).not.toMatch(/(?:^|\s)width:/);
  // The words themselves still do not break mid-phrase: they move under the strip whole.
  expect(rule(".round-shape")).toMatch(/white-space:\s*nowrap;/);
});
