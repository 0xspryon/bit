/** `When.svelte` (bug-forge C2 fix 1, build 3): the day form on screen, the full date on hover. */
import { afterEach, expect, test } from "bun:test";

import When from "../../src/lib/components/When.svelte";
import { dayText, fullDateText } from "../../src/lib/dates";
import { mountInto, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

test("it says the day form, with the full date in its title and datetime", () => {
  const now = new Date(2026, 10, 29, 12, 0).getTime();
  const at = new Date(2026, 10, 28, 18, 2).getTime();
  mounted.push(mountInto(When, { at, now }));
  const time = document.querySelector("time");
  expect(time?.textContent).toBe(dayText(at, now));
  expect(time?.textContent).toMatch(/^yesterday 18:02$/u);
  expect(time?.getAttribute("title")).toBe(fullDateText(at));
  expect(time?.getAttribute("datetime")).toBe(new Date(at).toISOString());
});
