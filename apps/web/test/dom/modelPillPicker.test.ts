/**
 * A settings pill (`ModelPillPicker`) over the instances the goal port runs on: the stock
 * Claude Code instance, a z.ai Claude Code instance on aliases, and Pi with its own levels
 * (H1–H3, D4, D5). Every part is said by its name, never an id or an alias; a Pi pill says
 * it runs with full access; a pick of the model's default stores `null`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  HarnessInstanceView,
  ModelPill,
  PromptRole,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import ModelPillPicker from "../../src/lib/components/ModelPillPicker.svelte";
import { harnessAskContext } from "../../src/lib/harnessAsk";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer } from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";
import HeldPill from "./fixtures/HeldPill.svelte";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const said = (element: Element | null | undefined): string =>
  (element?.textContent ?? "").replace(/\s+/g, " ").trim();

const effort = {
  id: "effort",
  label: "Thinking",
  type: "select" as const,
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
};
const piLevels = {
  id: "thinkingLevel",
  label: "Thinking",
  type: "select" as const,
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "max", label: "Maximum" },
  ],
};
const base = {
  version: "1",
  ready: true,
  auth: "unknown" as const,
  isDefault: false,
};
const INSTANCES: readonly HarnessInstanceView[] = [
  {
    ...base,
    instanceId: "claude-code",
    driver: "claude-code",
    displayName: "Claude Code",
    defaultModel: "claude-haiku-4-5",
    models: [{ id: "claude-haiku-4-5", optionDescriptors: [effort] }],
  },
  {
    ...base,
    isDefault: true,
    instanceId: "cc-zai",
    driver: "claude-code",
    displayName: "Claude Code · z.ai",
    defaultModel: "sonnet",
    models: [
      { id: "opus", label: "GLM-5.3", optionDescriptors: [effort] },
      {
        id: "sonnet",
        reportedAs: "glm-5.3-flash",
        optionDescriptors: [effort],
      },
    ],
  },
  {
    ...base,
    instanceId: "pi-zai",
    driver: "pi",
    displayName: "Pi · z.ai",
    defaultModel: "zai/glm-5.3-flash",
    models: [
      {
        id: "zai/glm-5.3-flash",
        label: "GLM-5.3 Flash",
        optionDescriptors: [piLevels],
      },
    ],
  },
];

const mount = (
  value: ModelPill,
  changes: ModelPill[] = [],
  role: PromptRole = "challenger",
) => {
  mounted.push(
    mountInto(ModelPillPicker, {
      value,
      instances: INSTANCES,
      role,
      onchange: (next: ModelPill) => changes.push(next),
      label: "Goal agent harness, model and thinking",
    }),
  );
  const chip = [
    ...document.querySelectorAll<HTMLButtonElement>("button.chip"),
  ].at(-1);
  if (chip === undefined) throw new Error("no pill");
  return chip;
};

describe("a settings pill over two Claude Code instances and Pi", () => {
  test("each instance by its name, each model by its label or the provider's name", () => {
    expect(
      said(mount({ harness: "cc-zai", model: "sonnet", thinking: "high" })),
    ).toBe("Claude Code · z.ai › glm-5.3-flash › High");
    expect(
      said(mount({ harness: "cc-zai", model: "opus", thinking: null })),
    ).toBe("Claude Code · z.ai › GLM-5.3 › Default");
    for (const chip of document.querySelectorAll("button.chip"))
      expect(chip.textContent).not.toContain("sonnet");
  });

  test("one mark from one map: a Claude Code goal agent's or worker's pill is full access, a challenger's on the same instance is not (goal port P8)", () => {
    const pill = { harness: "cc-zai", model: "opus", thinking: null };
    for (const role of ["goal", "worker", "main"] as const) {
      const chip = mount(pill, [], role);
      expect(
        said(
          chip
            .closest(".pill-picker")
            ?.querySelector(":scope > .explained > .full-access"),
        ),
      ).toBe("full access");
      expect(chip.getAttribute("aria-label")).toContain("(full access)");
    }
    const challenger = mount(pill, [], "challenger");
    expect(
      challenger.closest(".pill-picker")?.querySelector(".full-access"),
    ).toBeNull();
    expect(challenger.getAttribute("aria-label")).not.toContain("full access");
  });

  test("Pi's levels by their labels, and the full-access mark in its words and its name, on a role Pi runs full; none on a checking role (Follow-ups H)", () => {
    const pill = {
      harness: "pi-zai",
      model: "zai/glm-5.3-flash",
      thinking: "max",
    };
    const confined = mount(pill, [], "challenger");
    expect(
      confined.closest(".pill-picker")?.querySelector(".full-access"),
    ).toBeNull();
    expect(confined.getAttribute("aria-label")).not.toContain("full access");
    const chip = mount(pill, [], "goal");
    // The mark is beside the chip, not in it (P1 review, M1), and still in its name.
    expect(said(chip)).toBe("Pi · z.ai › GLM-5.3 Flash › Maximum");
    expect(
      said(
        chip
          .closest(".pill-picker")
          ?.querySelector(":scope > .explained > .full-access"),
      ),
    ).toBe("full access");
    expect(chip.getAttribute("aria-label")).toBe(
      "Goal agent harness, model and thinking: Pi · z.ai › GLM-5.3 Flash › Maximum (full access)",
    );
    // Its title says what full access means on Pi (goal port D1).
    expect(chip.title).toContain(
      "Full access: Pi has no permission gate: it can run any command.",
    );
  });

  test("the server's default is the first configured instance, named in the title (D4)", () => {
    const chip = mount({ harness: null, model: null, thinking: null });
    expect(said(chip)).toBe("Claude Code › claude-haiku-4-5 › Default");
    expect(chip.title).toContain(
      "Harness: the server's default, its first configured instance (Claude Code)",
    );
  });

  test("Pi's levels are offered, and picking Pi's default (labelled Default) stores null", async () => {
    const changes: ModelPill[] = [];
    const chip = mount(
      { harness: "pi-zai", model: "zai/glm-5.3-flash", thinking: "high" },
      changes,
    );
    click(chip);
    await settle();
    const rows = [
      ...document.querySelectorAll<HTMLButtonElement>(".option-row"),
    ];
    expect(rows.map((row) => said(row))).toEqual([
      "Default",
      "Low",
      "High",
      "Maximum",
    ]);
    const atDefault = rows[0];
    if (atDefault === undefined) throw new Error("no default row");
    click(atDefault);
    await settle();
    expect(changes).toEqual([
      { harness: "pi-zai", model: "zai/glm-5.3-flash", thinking: null },
    ]);
  });

  test("a pill naming an instance this server no longer configures is named by its id, and says so", () => {
    expect(
      said(mount({ harness: "cc-removed", model: "opus", thinking: "high" })),
    ).toBe("cc-removed (not configured) › opus › high");
  });

  test("squeezed, the model keeps its first 16 characters, all of a shorter name (M1)", () => {
    const pi = mount({
      harness: "pi-zai",
      model: "zai/glm-5.3-flash",
      thinking: null,
    });
    const minWidth = (chip: Element) =>
      chip.querySelector<HTMLElement>(".model")?.style.minWidth;
    // "GLM-5.3 Flash": all thirteen.
    expect(minWidth(pi)).toBe("13ch");
    const short = mount({ harness: "cc-zai", model: "opus", thinking: null });
    expect(said(short.querySelector(".model"))).toBe("GLM-5.3");
    expect(minWidth(short)).toBe("7ch");
  });

  test('squeezed, the level keeps its whole label: a chain row at 1024 reads "Default" (goal port P2 review; bug-forge 3)', () => {
    const levelMinWidth = (chip: Element) =>
      chip.querySelector<HTMLElement>(".thinking")?.style.minWidth;
    const atDefault = mount({
      harness: "pi-zai",
      model: "zai/glm-5.3-flash",
      thinking: null,
    });
    expect(said(atDefault.querySelector(".thinking"))).toBe("Default");
    expect(levelMinWidth(atDefault)).toBe("7ch");
    const high = mount({
      harness: "pi-zai",
      model: "zai/glm-5.3-flash",
      thinking: "high",
    });
    expect(levelMinWidth(high)).toBe("4ch");
  });
});

describe("the picker asks the harnesses when it opens (fuq, R1-L1)", () => {
  test("one ask of the instance shown per opening, and one when the rail moves; a loading line and no rows while it is out, the rows once it answers", async () => {
    const fake = new FakeServer();
    fake.onHarnesses = () => ({ _tag: "Ok", value: [...INSTANCES] });
    const app = new App(fake, new FakeCountdown());
    mounted.push(
      mountInto(
        HeldPill,
        {
          start: { harness: "cc-zai", model: "sonnet", thinking: "high" },
          instances: INSTANCES,
          role: "challenger" as PromptRole,
          label: "Goal agent harness, model and thinking",
        },
        harnessAskContext({
          ask: (instance) => app.askHarnesses(instance),
          asking: (instance) => app.askingHarness(instance),
        }),
      ),
    );
    const chip = document.querySelector<HTMLButtonElement>("button.chip");
    if (chip === null) throw new Error("no pill");
    const asked = () =>
      fake.calls
        .filter((call) => call.method === "harnesses")
        .map((call) => String(call.args[1]));
    await settle();
    expect(fake.countOf("harnesses")).toBe(0);

    const release = fake.hold("harnesses");
    click(chip);
    await settle();
    expect(fake.countOf("harnesses")).toBe(1);
    // The pill's own instance alone: another that is slow to answer does not hold it.
    expect(asked()).toEqual(["cc-zai"]);
    const status = document.querySelector(".models-asking");
    expect(said(status)).toBe(
      "Asking Claude Code · z.ai which models it offers…",
    );
    expect(status?.getAttribute("role")).toBe("status");
    expect(
      document.querySelector(".model-list")?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(document.querySelectorAll(".model-list .model-row").length).toBe(0);
    // The thinking column offers no level from the answer about to be replaced (Q1-n1).
    expect(document.querySelectorAll(".option-row").length).toBe(0);
    const levels = document.querySelector(".options-asking");
    expect(said(levels)).toBe("The levels come with its answer.");
    expect(levels?.getAttribute("aria-busy")).toBe("true");

    release();
    await settle();
    expect(document.querySelector(".models-asking")).toBeNull();
    expect(document.querySelector(".options-asking")).toBeNull();
    expect(document.querySelectorAll(".option-row").length).toBeGreaterThan(0);
    expect(
      document.querySelector(".model-list")?.hasAttribute("aria-busy"),
    ).toBe(false);
    expect(
      [...document.querySelectorAll(".model-list .model-name")].map((row) =>
        said(row),
      ),
    ).toEqual(["GLM-5.3", "glm-5.3-flash"]);
    expect(fake.countOf("harnesses")).toBe(1);

    // Another instance in the rail: that one is asked, and only it says it is asking.
    const held = fake.hold("harnesses");
    const pi = [...document.querySelectorAll<HTMLElement>(".rail-row")].find(
      (row) => said(row).includes("Pi · z.ai"),
    );
    if (pi === undefined) throw new Error("no Pi row");
    click(pi);
    await settle();
    expect(asked()).toEqual(["cc-zai", "pi-zai"]);
    expect(said(document.querySelector(".models-asking"))).toBe(
      "Asking Pi · z.ai which models it offers…",
    );
    held();
    await settle();
    expect(document.querySelector(".models-asking")).toBeNull();

    press("Escape");
    await settle();
    click(chip);
    await settle();
    expect(fake.countOf("harnesses")).toBe(3);
  });
});
