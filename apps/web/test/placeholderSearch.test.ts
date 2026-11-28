/**
 * The placeholder sections' filter (bug-forge 1, 2026-11-28): Findings, Evidence, Workers,
 * Blockers and Event log share `Target.svelte`'s fallback, whose search icon sat on a line
 * of its own above the input because no rule placed it. The input keeps 32 px of left
 * padding for it; the icon has to be taken out of the flow and laid over that padding.
 *
 * Read from the component's style block: the server renderer leaves scoped CSS out, and a
 * DOM suite does not lay out.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("../src/lib/screens/Target.svelte", import.meta.url),
  "utf8",
);
const style = /<style>([\s\S]*)<\/style>/.exec(source)?.[1] ?? "";

/** The declarations of the one rule whose selector is exactly `selector`. */
const rule = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(style)?.[1] ??
    ""
  );
};

describe("the placeholder sections' search field", () => {
  test("the icon is laid over the input, not above it", () => {
    expect(rule(".search-wrap :global(.search-icon)")).toContain(
      "position: absolute",
    );
    expect(rule(".search-wrap")).toContain("position: relative");
    expect(rule(".search")).toContain("padding: 0 12px 0 32px");
  });
});
