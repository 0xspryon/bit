/**
 * The model chip in a chat's composer strip wraps its parts, each whole (er fix 1, L4).
 *
 * At 768 an attempt's composer is about 280px wide, and its held chip — `Pi · z.ai ›
 * GLM-5.3-Flash › Default` with the full-access mark — read "Pi …" and "full a…". With
 * `wrap` the chip breaks between parts, each part carrying the separator that follows it,
 * so a line never begins with "›" and no part is cut while it fits the strip. The DOM suite
 * lays nothing out, so what is held here is the structure and the style rule; the widths
 * were measured in a browser at 768 and 1024 (`bit_evidence/er-fix1/`).
 */
import { afterEach, describe, expect, test } from "bun:test";

import ModelChip from "../../src/lib/components/ModelChip.svelte";
import { mountInto, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (element: Element | null | undefined): string =>
  (element?.textContent ?? "").replace(/\s+/g, " ").trim();

const chip = (wrap: boolean) => {
  const one = mountInto(ModelChip, {
    kind: "held",
    wrap,
    harness: "Pi · z.ai",
    model: "zai/glm-5.3-flash",
    modelLabel: "GLM-5.3-Flash",
    thinking: "Default",
    fullAccess: true,
  });
  mounted.push(one);
  return one.target.querySelector(".chip");
};

describe("the model chip's wrap mode (er fix 1, L4)", () => {
  test("wrap: parts each carry the separator after them; the mark is whole", () => {
    const held = chip(true);
    expect(held?.classList.contains("wrap")).toBe(true);
    const parts = [...(held?.querySelectorAll(":scope > .part") ?? [])].map(
      (part) => text(part),
    );
    expect(parts).toEqual(["Pi · z.ai ›", "GLM-5.3-Flash ›", "Default"]);
    const mark = held?.querySelector(".full-access");
    expect(text(mark)).toBe("full access");
    // Whole: the mark that may ellipse is the one-line chip's.
    expect(mark?.classList.contains("shrink")).toBe(false);
    expect(text(held)).toBe("Pi · z.ai › GLM-5.3-Flash › Default full access");
  });

  test("one line, elsewhere: unchanged, no parts, the mark may ellipse", () => {
    const held = chip(false);
    expect(held?.classList.contains("wrap")).toBe(false);
    expect(held?.querySelectorAll(".part")).toHaveLength(0);
    expect(
      held?.querySelector(".full-access")?.classList.contains("shrink"),
    ).toBe(true);
  });

  test("the wrap rule lets the chip grow a line, and every composer chip asks for it", async () => {
    const source = await Bun.file(
      new URL("../../src/lib/components/ModelChip.svelte", import.meta.url),
    ).text();
    const rule = /\.chip\.wrap\s*\{([^}]*)\}/.exec(source)?.[1] ?? "";
    expect(rule).toMatch(/flex-wrap:\s*wrap;/);
    expect(rule).toMatch(/height:\s*auto;/);
    for (const [file, wraps] of [
      ["screens/AttemptTranscript.svelte", 1],
      ["components/GoalModelPicker.svelte", 3],
      ["components/ImporterModelPicker.svelte", 3],
    ] as const) {
      const caller = await Bun.file(
        new URL(`../../src/lib/${file}`, import.meta.url),
      ).text();
      const asked =
        (caller.match(/<ModelChip\s+kind="held"\s+wrap\b/g)?.length ?? 0) +
        (caller.match(/<ModelSelector\s+chipWrap\b/g)?.length ?? 0);
      expect(`${file}: ${String(asked)}`).toBe(`${file}: ${String(wraps)}`);
    }
  });
});
