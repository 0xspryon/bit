/**
 * Every agent-definition menu where a definition is chosen (bug-forge C3: A9 H4 Suggest a
 * worker, H6 challengers and default worker, A10 T1 Goal defaults): it opens on a Search agents
 * field that filters by name and description, lists rows as Agents does, shows five before the
 * list scrolls, pins Open Agents settings… under the list, and has no role or count header.
 *
 * Strings only in assertions.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { AgentDefinitionView } from "@bit/contracts";

import WorkerDefinitionPicker from "../../src/lib/components/WorkerDefinitionPicker.svelte";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const worker = (
  id: string,
  description: string,
  over: Partial<AgentDefinitionView> = {},
): AgentDefinitionView => ({
  id,
  role: "worker",
  description,
  label: id === "worker" ? "default" : "custom",
  file: `${id}.md`,
  ...over,
});

const SEVEN = [
  worker("worker", "Runs one attempt on one intent against the target."),
  worker("race-conditions", "Sends the same request in parallel."),
  worker("idor-hunter", "Swaps object ids between accounts."),
  worker("timing", "Measures response times."),
  worker("headers", "Varies request headers."),
  worker("replay", "Replays captured requests."),
  worker("mass-assign", "Adds fields the form never sends."),
];

const open = async (
  props: Partial<{
    value: string;
    definitions: readonly AgentDefinitionView[];
  }> = {},
) => {
  const picked: string[] = [];
  const settings: string[] = [];
  mounted.push(
    mountInto(WorkerDefinitionPicker, {
      value: props.value ?? "race-conditions",
      definitions: props.definitions ?? SEVEN,
      label: "Worker definition",
      onchange: (id: string) => picked.push(id),
      ondefinition: (action: { kind: string }) => settings.push(action.kind),
    }),
  );
  document.querySelector<HTMLButtonElement>("button.worker-definition")?.click();
  await settle();
  return { picked, settings };
};

const menu = () => document.querySelector('[role="menu"]');
const rowNames = (): string[] =>
  [...(menu()?.querySelectorAll(".list .item .label") ?? [])].map((each) =>
    (each.textContent ?? "").trim(),
  );

describe("an agent-definition menu (bug-forge C3)", () => {
  test("opens on Search agents, with no header row; rows as Agents lists them, the current one checked", async () => {
    await open();
    const search = menu()?.querySelector<HTMLInputElement>(
      "input[type=search]",
    );
    expect(search?.getAttribute("placeholder")).toBe("Search agents");
    expect(document.activeElement === search).toBe(true);
    expect(menu()?.querySelector(".heading")).toBeNull();
    // bit's default first, then the rest by name.
    expect(rowNames()).toEqual([
      "worker",
      "headers",
      "idor-hunter",
      "mass-assign",
      "race-conditions",
      "replay",
      "timing",
    ]);
    const current = menu()?.querySelector('[aria-checked="true"]');
    expect((current?.textContent ?? "").replace(/\s+/g, " ")).toContain(
      "race-conditions",
    );
    const row = (current?.textContent ?? "").replace(/\s+/g, " ");
    expect(row).toContain("Sends the same request in parallel.");
    expect(row).toContain("custom");
    expect(row).toContain("race-conditions.md");
  });

  test("five rows in view, the rest scrolling; Open Agents settings… pinned under the list", async () => {
    const { settings } = await open();
    const list = menu()?.querySelector<HTMLElement>(".list");
    expect(list?.classList.contains("scrolls")).toBe(true);
    expect(list?.style.maxHeight ?? "").toContain("5 *");
    const pinned = menu()?.querySelector<HTMLButtonElement>(".item.pinned");
    expect((pinned?.textContent ?? "").replace(/\s+/g, " ").trim()).toBe(
      "Open Agents settings… Target settings › Agents",
    );
    // Pinned: outside the scrolling list, after it.
    expect(list?.contains(pinned ?? null)).toBe(false);
    pinned?.click();
    await settle();
    expect(settings).toEqual(["settings"]);
  });

  test("typing filters by name and description; the pinned entry stays; Enter picks the first match", async () => {
    const { picked } = await open();
    const search = menu()?.querySelector<HTMLInputElement>(
      "input[type=search]",
    );
    if (search === null || search === undefined) throw new Error("no search");
    search.value = "object ids";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(rowNames()).toEqual(["idor-hunter"]);
    search.value = "TIM";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(rowNames()).toEqual(["timing"]);
    expect(menu()?.querySelector(".item.pinned")).not.toBeNull();
    search.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await settle();
    expect(picked).toEqual(["timing"]);
    search.value = "nothing like this";
  });

  test("a search that matches nothing says so", async () => {
    await open();
    const search = menu()?.querySelector<HTMLInputElement>(
      "input[type=search]",
    );
    if (search === null || search === undefined) throw new Error("no search");
    search.value = "zzz";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(rowNames()).toEqual([]);
    expect(menu()?.textContent ?? "").toContain("Nothing matches.");
  });
});
