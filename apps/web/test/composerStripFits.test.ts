/**
 * The composer's control row fits at tablet width (er, D1).
 *
 * At 768 an ended attempt's composer strip — its agent pill, then the model chip with its
 * full-access mark — was wider than the row, and with nothing to wrap it the chips ran under
 * the Send button. The chips now sit in a box of their own that takes only what the buttons
 * leave (`flex: 1 1 0`, `min-width: 0`) and wraps, and a chip alone on its line is no wider
 * than the line. Measured in a browser at 768 and 1024 (`bit_evidence/er/`); held here as
 * strings from the component's style block and markup, because the DOM suite lays nothing
 * out — so nothing else would notice the declarations going back.
 */
import { expect, test } from "bun:test";

const source = await Bun.file(
  new URL("../src/lib/components/ChatComposer.svelte", import.meta.url),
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

test("the strip's chips wrap in what the buttons leave, and never run under Send", () => {
  const items = rule(".strip-items");
  expect(items).toMatch(/flex-wrap:\s*wrap;/);
  expect(items).toMatch(/flex:\s*1 1 0;/);
  expect(items).toMatch(/min-width:\s*0;/);
  expect(rule(".strip-items > :global(*)")).toMatch(/max-width:\s*100%;/);
  // The caller's chips render inside the box; the send controls come after it, outside.
  const markup = source.slice(source.indexOf('<div class="strip">'));
  const box = markup.indexOf('<div class="strip-items">');
  const chips = markup.indexOf("{@render strip?.()}");
  const boxEnd = markup.indexOf("</div>", chips);
  const send = markup.indexOf("sendable}");
  expect(box).toBeGreaterThan(-1);
  expect(chips).toBeGreaterThan(box);
  expect(send).toBeGreaterThan(boxEnd);
  // No spacer left beside the box: it is what pushes Send to the right now.
  expect(markup).not.toContain('class="grow"');
});
