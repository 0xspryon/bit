/**
 * The Harness · Model · Reasoning selector mounted on its own, outside any chat (A6 chat
 * generalisation, slice 2): what A9 H4f's Suggest-a-worker dialog and H6's chain rows mount.
 * Every value is the caller's; the selector only reports picks.
 */
import { afterEach, describe, expect, test } from "bun:test";

import ModelSelector from "../../src/lib/components/ModelSelector.svelte";
import { mockHarnesses } from "../../src/lib/mockImporter";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

describe("the model selector, alone", () => {
  test("opens from its chip and reports a harness and a model picked", async () => {
    const instances = mockHarnesses();
    const first = instances[0];
    if (first === undefined) throw new Error("no harness");
    const picked: string[] = [];
    mounted.push(
      mountInto(ModelSelector, {
        role: "challenger",
        instances,
        active: first,
        model: first.defaultModel,
        modelView: first.models.find((each) => each.id === first.defaultModel),
        descriptors: [],
        selections: [],
        dropped: [],
        harness: first.displayName,
        subject: "A worker",
        onPickInstance: (instanceId: string) =>
          picked.push(`instance ${instanceId}`),
        onPickModel: (modelId: string) => picked.push(`model ${modelId}`),
        onPickOption: () => undefined,
      }),
    );
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no chip");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(chip.textContent ?? "").toContain(first.defaultModel);
    click(chip);
    await settle();
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    const rows = [
      ...document.querySelectorAll<HTMLElement>("button.model-row"),
    ];
    const other = rows.find(
      (row) => !(row.textContent ?? "").includes(first.defaultModel),
    );
    if (other === undefined) throw new Error("no second model");
    click(other);
    await settle();
    const otherModel = first.models.find(
      (each) => each.id !== first.defaultModel,
    );
    expect(picked).toEqual([`model ${otherModel?.id ?? ""}`]);
    // A pick may close the list: open it again for the harness.
    if (chip.getAttribute("aria-expanded") !== "true") {
      click(chip);
      await settle();
    }
    const harnesses = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    const secondInstance = instances[1];
    expect(secondInstance).toBeDefined();
    const second = harnesses.find(
      (row) => row.getAttribute("aria-selected") === "false",
    );
    // Unconditional: a selector with two harnesses offers the one not picked.
    expect(second).toBeDefined();
    if (second === undefined) return;
    click(second);
    await settle();
    expect(picked.at(-1)).toBe(`instance ${secondInstance?.instanceId ?? ""}`);
  });
});

describe("two Claude Code instances (harness instances, slice 1)", () => {
  const instance = (
    instanceId: string,
    displayName: string,
    models: readonly { id: string; label?: string; reportedAs?: string }[],
  ) => ({
    instanceId,
    driver: "claude-code",
    displayName,
    version: "2.1.310",
    ready: true,
    auth: "unknown" as const,
    isDefault: instanceId === "claude-code",
    defaultModel: models[0]?.id ?? "",
    models,
  });
  const stock = instance("claude-code", "Claude Code", [
    { id: "claude-haiku-4-5" },
  ]);
  const zai = instance("cc-zai", "Claude Code · z.ai", [
    { id: "sonnet", label: "GLM-5.3 Flash" },
    { id: "opus", label: "GLM-5.3" },
  ]);

  const mountOn = (active: typeof stock) =>
    mounted.push(
      mountInto(ModelSelector, {
        role: "challenger",
        instances: [stock, zai],
        active,
        model: active.defaultModel,
        modelView: active.models[0],
        descriptors: [],
        selections: [],
        dropped: [],
        harness: active.displayName,
        onPickInstance: () => undefined,
        onPickModel: () => undefined,
        onPickOption: () => undefined,
      }),
    );

  test("the pill names the instance and the model's configured label, so the two never look the same (goal port, H1/H2)", () => {
    mountOn(zai);
    mountOn(stock);
    const chips = [...document.querySelectorAll<HTMLElement>("button.chip")];
    expect(
      chips.map((chip) => chip.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "Claude Code · z.ai › GLM-5.3 Flash",
      "Claude Code › claude-haiku-4-5",
    ]);
  });

  test("the model is named by its label, never the alias, and a Claude Code pill carries no full-access mark (follow-ups A; D5)", () => {
    mountOn(zai);
    const chip = document.querySelector<HTMLElement>("button.chip");
    expect(chip?.querySelector(".model")?.textContent?.trim()).toBe(
      "GLM-5.3 Flash",
    );
    expect(chip?.textContent).not.toContain("sonnet");
    expect(chip?.querySelector(".full-access")).toBeNull();
  });

  test("a row says the provider's name beside the label, and alone where there is no label (follow-ups A)", async () => {
    const named = instance("cc-zai", "Claude Code · z.ai", [
      { id: "sonnet", label: "GLM-5.3 Flash", reportedAs: "glm-5.3-flash" },
      { id: "opus", reportedAs: "glm-5.3" },
    ]);
    mountOn(named);
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no chip");
    click(chip);
    await settle();
    const rows = [
      ...document.querySelectorAll<HTMLElement>("button.model-row"),
    ].map((row) => row.textContent?.replace(/\s+/g, " ").trim());
    expect(rows).toEqual(["GLM-5.3 Flash glm-5.3-flash default", "glm-5.3"]);
  });

  test("the picker lists the instance's models by label, with the id a run names", async () => {
    mountOn(zai);
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no chip");
    click(chip);
    await settle();
    const rows = [
      ...document.querySelectorAll<HTMLElement>("button.model-row"),
    ].map((row) => row.textContent?.replace(/\s+/g, " ").trim());
    expect(rows).toEqual(["GLM-5.3 Flash sonnet default", "GLM-5.3 opus"]);
    const rail = [...document.querySelectorAll<HTMLElement>(".rail-name")].map(
      (name) => name.textContent?.trim(),
    );
    expect(rail).toEqual(["Claude Code default", "Claude Code · z.ai"]);
  });

  test("a model with nothing to choose is named by its label in the options column (follow-ups A review, L1)", async () => {
    mountOn(zai);
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no chip");
    click(chip);
    await settle();
    const column = document.querySelector(".options")?.textContent ?? "";
    expect(column.replace(/\s+/g, " ")).toContain(
      "GLM-5.3 Flash offers nothing to choose beyond itself.",
    );
    expect(column).not.toContain("sonnet");
  });
});

describe("an instance's notice (follow-ups B, item 2)", () => {
  const NOTICE =
    "Pi sessions run without a cgroup of their own (systemd user manager not reachable), so a job an agent leaves running in the background can outlive its session, and memoryMax 2G is not applied.";
  const pi = {
    instanceId: "pi-zai",
    driver: "pi",
    displayName: "Pi · z.ai",
    version: "1.5.2",
    ready: true,
    auth: "unknown" as const,
    isDefault: false,
    defaultModel: "zai/glm-5.3-flash",
    models: [{ id: "zai/glm-5.3-flash", label: "GLM-5.3-Flash" }],
    notice: NOTICE,
  };
  const stock = {
    instanceId: "claude-code",
    driver: "claude-code",
    displayName: "Claude Code",
    version: "2.1.310",
    ready: true,
    auth: "unknown" as const,
    isDefault: true,
    defaultModel: "claude-haiku-4-5",
    models: [{ id: "claude-haiku-4-5" }],
  };
  const open = async (
    active: typeof stock | typeof pi,
    role: "challenger" | "worker" = "challenger",
  ) => {
    mounted.push(
      mountInto(ModelSelector, {
        role,
        instances: [stock, pi],
        active,
        model: active.defaultModel,
        modelView: active.models[0],
        descriptors: [],
        selections: [],
        dropped: [],
        harness: active.displayName,
        onPickInstance: () => undefined,
        onPickModel: () => undefined,
        onPickOption: () => undefined,
      }),
    );
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no chip");
    click(chip);
    await settle();
  };

  test("is marked on its row in the rail, and said in full over its models while it is picked", async () => {
    // Picked for a worker, which runs with full access on Pi.
    await open(pi, "worker");
    const rows = [...document.querySelectorAll<HTMLElement>(".rail-row")].map(
      (row) => row.textContent?.replace(/\s+/g, " ").trim(),
    );
    // A worker has full access on both harnesses, so both rows are marked.
    expect(rows).toEqual([
      "C Claude Code default 2.1.310 full access",
      "P Pi · z.ai 1.5.2 full access See its notice",
    ]);
    expect(
      document
        .querySelector(".models-notice")
        ?.textContent?.replace(/\s+/g, " ")
        .trim(),
    ).toBe(`Pi · z.ai: ${NOTICE}`);
    // What its full-access mark means on Pi, said in full where it is picked (goal port D1).
    expect(
      document
        .querySelector(".access-notice")
        ?.textContent?.replace(/\s+/g, " ")
        .trim(),
    ).toBe(
      "Full access on Pi · z.ai: Pi has no permission gate: it can run any command.",
    );
  });

  test("picked for a challenger, which Pi confines (Follow-ups H), Pi carries its notice but no full-access mark or sentence", async () => {
    await open(pi);
    const rows = [...document.querySelectorAll<HTMLElement>(".rail-row")].map(
      (row) => row.textContent?.replace(/\s+/g, " ").trim(),
    );
    expect(rows).toEqual([
      "C Claude Code default 2.1.310",
      "P Pi · z.ai 1.5.2 See its notice",
    ]);
    expect(document.querySelector(".access-notice")).toBeNull();
  });

  test("is not said over another instance's models", async () => {
    await open(stock);
    expect(document.querySelector(".models-notice")).toBeNull();
    expect(document.querySelectorAll(".rail-note")).toHaveLength(1);
  });
});
