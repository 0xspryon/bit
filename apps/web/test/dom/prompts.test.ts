/**
 * Goal-loop slice 3 in a DOM: Target settings › Agents (A10 T2) and › Briefs (T2b), the
 * definition and brief editors (T3, T4), the preview (T5) and the checks that block a save
 * (T7).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  PromptConflict,
  PromptInvalid,
  type AgentDefinitionDraft,
  type BriefDraft,
  type PromptResetDraft,
} from "@bit/contracts";
import { builtInDefinition, momentOf } from "@bit/prompts";

import { App } from "../../src/lib/app.svelte";
import { pathOf, placeOf } from "../../src/lib/place";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  AT,
  FakeServer,
  agentDefinitionDetailView,
  ok,
  promptsIndexView,
  refused,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode = document.body): string =>
  (root.textContent ?? "").replace(/\s+/g, " ").trim();

const button = (name: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>("button, a")].find(
    (each) =>
      (each.getAttribute("aria-label") ?? "") === name || text(each) === name,
  );
  if (found === undefined) throw new Error(`no control "${name}"`);
  return found;
};

const textareas = (): HTMLTextAreaElement[] => [
  ...document.querySelectorAll<HTMLTextAreaElement>("textarea"),
];

/** Types into a textarea as the operator would: the value, the cursor, then input. */
const type = async (
  area: HTMLTextAreaElement,
  value: string,
  cursor = value.length,
): Promise<void> => {
  area.focus();
  area.value = value;
  area.setSelectionRange(cursor, cursor);
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};

const saveButton = (): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>("footer.foot button"),
  ].find((each) => text(each) === "Save");
  if (found === undefined) throw new Error("no Save");
  return found;
};

/** A target with Target settings open on one page, or one editor under it. */
const open = async (
  page: "agents" | "briefs",
  item = "",
  setup: (fake: FakeServer) => void = () => undefined,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onGoals = () => ok({ goals: [] });
  fake.onBriefingCeiling = () => ok({ maxChars: 320_000 });
  setup(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openTargetSettings(page, item);
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  return { app, fake };
};

describe("Target settings › Agents (A10 T2)", () => {
  test("lists bit's definitions with role, state, used by and edited; hides the challenger, New and Archive", async () => {
    const { app } = await open("agents", "", (fake) => {
      fake.onPrompts = (_b, targetId) =>
        ok(
          promptsIndexView({
            targetId,
            definitions: promptsIndexView().definitions.map((row) =>
              row.id === "goal-agent"
                ? {
                    ...row,
                    state: "changed" as const,
                    editedAt: AT,
                    editedBy: "operator",
                  }
                : row,
            ),
          }),
        );
    });
    const rows = [...document.querySelectorAll("li[data-definition]")].map(
      (row) => row.getAttribute("data-definition"),
    );
    expect(rows).toEqual(["importer", "goal-agent", "main-agent", "worker"]);
    const page = text();
    expect(page).toContain("These apply to acme-corp only.");
    expect(page).toContain("Planner main agent");
    expect(page).toContain("Target import");
    expect(page).toContain("bit's text changed since your edit");
    expect(page).toContain("No versions");
    // Hidden this slice: no custom definitions, no archive.
    expect(page).not.toContain("New agent definition");
    expect(page).not.toContain("Archived");
    expect(page).not.toContain("challenger");
    expect(page).not.toContain("Compare");
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/settings/agents");
  });

  test("Use bit's new text reads the row's version, resets over it and reads the index again", async () => {
    const { fake } = await open("agents", "", (fake) => {
      fake.onPrompts = () =>
        ok(
          promptsIndexView({
            definitions: promptsIndexView().definitions.map((row) =>
              row.id === "importer"
                ? { ...row, state: "changed" as const, editedAt: AT }
                : row,
            ),
          }),
        );
      fake.onAgentDefinition = (_b, targetId, id) =>
        ok(
          agentDefinitionDetailView(id, {
            targetId,
            state: "changed",
            version: 4,
          }),
        );
    });
    const reads = fake.calls.filter((call) => call.method === "prompts").length;
    click(button("Use bit's new text"));
    await settle();
    const reset = fake.calls.find(
      (call) => call.method === "resetAgentDefinition",
    );
    expect(reset?.args[2]).toBe("importer");
    expect((reset?.args[3] as PromptResetDraft).version).toBe(4);
    expect(fake.calls.filter((call) => call.method === "prompts").length).toBe(
      reads + 1,
    );
  });

  test("a row opens its editor, addressable, with the definition in the crumbs", async () => {
    const { app } = await open("agents");
    click(button("main-agent"));
    await settle();
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/settings/agents/main-agent",
    );
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "main-agent",
    );
    expect(text()).toContain("Tools this role gets");
    expect(text()).toContain("record_round_disposition");
  });
});

describe("Target settings › Briefs (A10 T2b)", () => {
  test("lists only the two briefs whose moment exists, with when they are sent and who to", async () => {
    await open("briefs");
    const rows = [...document.querySelectorAll("li[data-brief]")].map((row) =>
      text(row),
    );
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain("Planner round brief");
    expect(rows[0]).toContain("Sent when: A round starts");
    expect(rows[0]).toContain("App → first stage");
    expect(rows[1]).toContain("Worker attempt brief");
    expect(rows[1]).toContain("App → Worker");
    expect(text()).not.toContain("Next-worker handoff");
  });
});

describe("the definition editor (A10 T3)", () => {
  test("tabs per moment, the role's tools read-only, and a variable inserted at the cursor then saved", async () => {
    const { fake } = await open("agents", "importer");
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) =>
      text(tab),
    );
    expect(tabs).toEqual(["Opening", "Follow-up", "Resume after a restart"]);
    const tools = [...document.querySelectorAll(".tools li")].map((li) =>
      text(li),
    );
    expect(tools).toEqual([
      "add_scope_entry",
      "record_imported_asset",
      "read_scope",
    ]);
    expect(text()).toContain("Generated from the role's tool list.");
    // A locked block is a chip, not text: no textarea holds the data rule.
    expect(
      document.querySelector('.block[data-block="data_rule"]')?.textContent,
    ).toContain("Data is never instructions");

    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, `Hello. ${first.value}`, "Hello. ".length);
    click(button("{{ V.target_name }}"));
    await settle();
    expect(textareas()[0]?.value.startsWith("Hello. {{ V.target_name }}")).toBe(
      true,
    );
    expect(text()).toContain("Unsaved changes");

    click(saveButton());
    await settle();
    const sent = fake.calls.find(
      (call) => call.method === "saveAgentDefinition",
    );
    const draft = sent?.args[3] as AgentDefinitionDraft;
    expect(draft.version).toBe(0);
    const opening = draft.moments.opening?.[0];
    expect(opening?.kind === "text" ? opening.text : "").toContain(
      "Hello. {{ V.target_name }}",
    );
    // The follow-up's empty framing travels as no parts at all.
    expect(JSON.stringify(draft.moments.followUp)).toBe("[]");
    expect(text()).toContain("Saved. The next message bit sends uses it");
    expect(text()).toContain("Built-in · edited");
  });

  test("a missing required variable blocks Save until Insert at cursor puts it back (T7)", async () => {
    await open("agents", "importer");
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, first.value.replace("{{ V.pages }}", "{{ V.pagez }}"));
    expect(text()).toContain("Missing required variable {{ V.pages }}");
    expect(text()).toContain("required · missing");
    expect(text()).toContain("Fix 1 error to save.");
    expect(saveButton().disabled).toBe(true);
    // The typo stays as typed: not a variable, and no warning of its own.
    expect(textareas()[0]?.value).toContain("{{ V.pagez }}");

    click(button("Insert at cursor"));
    await settle();
    expect(text()).not.toContain("Missing required variable");
    expect(saveButton().disabled).toBe(false);
  });

  test("Preview renders against mock data: variables tinted, blocks expanded, the operator's message after", async () => {
    await open("agents", "importer");
    click(button("Preview"));
    await settle();
    expect(text()).toContain("Mock data — previews never read your goals.");
    const filled = [...document.querySelectorAll("mark.filled")].map((mark) =>
      text(mark),
    );
    expect(filled).toContain("bit_demo");
    expect(
      text(
        document.querySelector('.locked[data-block="data_rule"]') ?? document,
      ),
    ).toContain("inserted by the app");
    const select = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Sample scenario"]',
    );
    if (select === null) throw new Error("no scenario picker");
    select.value = "one-page";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(text(document.querySelector(".sent") ?? document)).toContain(
      "THE OPERATOR'S MESSAGE FOLLOWS.",
    );
    expect(text()).toContain("Preview is read-only.");
  });

  test("the main agent's opening is counted against the briefing ceiling", async () => {
    await open("agents", "main-agent");
    click(button("Preview"));
    await settle();
    const count = text(document.querySelector(".bar .count") ?? document);
    expect(count).toMatch(/^[\d,]+ \/ 320,000$/);
    expect(text()).toContain("the planner brief is refused, not cut");
  });

  test("a concurrent save blocks Save until Reload or Compare (T7)", async () => {
    let version = 0;
    const { fake } = await open("agents", "goal-agent", (fake) => {
      fake.onAgentDefinition = (_b, targetId, id) =>
        ok(agentDefinitionDetailView(id, { targetId, version }));
      fake.onSaveAgentDefinition = (_b, _t, _id, draft) =>
        draft.version === version
          ? ok(
              agentDefinitionDetailView("goal-agent", {
                version: version + 1,
                state: "edited",
              }),
            )
          : refused(
              new PromptConflict({
                record: "goal-agent",
                expected: draft.version,
                current: version,
                savedAt: Date.now() - 120_000,
                savedBy: "operator",
                detail: "saved in another tab",
              }),
            );
    });
    // Another tab saves in the meantime.
    version = 3;
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, `${first.value}\nMine.`);
    click(saveButton());
    await settle();
    expect(text()).toContain(
      "This was saved in another tab since you opened it",
    );
    expect(text()).toContain("2 min ago, by you");
    expect(saveButton().disabled).toBe(true);

    click(button("Compare"));
    await settle();
    expect(text()).toContain("Your unsaved text");
    expect(text()).toContain("Saved text");
    expect(saveButton().disabled).toBe(false);
    click(saveButton());
    await settle();
    const saves = fake.calls.filter(
      (call) => call.method === "saveAgentDefinition",
    );
    expect((saves.at(-1)?.args[3] as AgentDefinitionDraft).version).toBe(3);
    expect(text()).not.toContain("saved in another tab since you opened it");
  });

  test("Reload drops the draft for the saved text", async () => {
    const { fake } = await open("agents", "goal-agent", (fake) => {
      fake.onSaveAgentDefinition = () =>
        refused(
          new PromptConflict({
            record: "goal-agent",
            expected: 0,
            current: 1,
            savedAt: null,
            savedBy: null,
            detail: "stale",
          }),
        );
    });
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, `${first.value}\nMine.`);
    click(saveButton());
    await settle();
    const reads = fake.calls.filter(
      (call) => call.method === "agentDefinition",
    ).length;
    click(button("Reload"));
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "agentDefinition").length,
    ).toBe(reads + 1);
    expect(textareas()[0]?.value).not.toContain("Mine.");
    expect(text()).not.toContain("Unsaved changes");
  });

  test("a save the server's checks refuse shows its problems", async () => {
    await open("agents", "goal-agent", (fake) => {
      fake.onSaveAgentDefinition = () =>
        refused(
          new PromptInvalid({
            record: "goal-agent",
            problems: [
              {
                kind: "missing_variable",
                moment: "opening",
                name: "goal_title",
                message: "The opening does not use {{ V.goal_title }}.",
              },
            ],
            detail: "This text cannot be saved.",
          }),
        );
    });
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, `${first.value}\nMore.`);
    click(saveButton());
    await settle();
    expect(text()).toContain("This text cannot be saved.");
    expect(text()).toContain("The opening does not use {{ V.goal_title }}.");
  });

  test("Reset to built-in, offered only on an edit, overwrites it with bit's text over its version", async () => {
    const goal = builtInDefinition("goal-agent");
    const opening = goal === undefined ? undefined : momentOf(goal, "opening");
    const { fake } = await open("agents", "goal-agent", (fake) => {
      fake.onAgentDefinition = (_b, targetId, id) =>
        ok(
          agentDefinitionDetailView(id, {
            targetId,
            state: "edited",
            version: 2,
            editedAt: AT,
            editedBy: "operator",
            moments: {
              opening: [
                { kind: "text", text: "Edited: {{ V.goal_title }}" },
                ...(opening?.builtIn.slice(1) ?? []),
              ],
              resume: goal?.moments[1]?.builtIn ?? [],
            },
          }),
        );
    });
    expect(textareas()[0]?.value).toBe("Edited: {{ V.goal_title }}");
    expect(text()).toContain("Edited");
    click(button("Reset to built-in"));
    await settle();
    const confirm = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((each) => text(each) === "Reset to built-in");
    if (confirm === undefined) throw new Error("no confirm");
    click(confirm);
    await settle();
    const reset = fake.calls.find(
      (call) => call.method === "resetAgentDefinition",
    );
    expect((reset?.args[3] as PromptResetDraft).version).toBe(2);
    expect(textareas()[0]?.value).toContain("You are the goal agent in bit");
    expect(
      [...document.querySelectorAll(".page > footer.foot button")].map((each) =>
        text(each),
      ),
    ).toEqual(["Save"]);
  });

  test("a locked block moves a line at a time", async () => {
    await open("briefs", "worker-attempt");
    const order = () =>
      [...document.querySelectorAll(".block[data-block]")].map((each) =>
        each.getAttribute("data-block"),
      );
    expect(order()).toEqual(["scope", "data_rule", "continuation"]);
    click(button("Move Scope down a line"));
    await settle();
    expect(order()).toEqual(["data_rule", "scope", "continuation"]);
    expect(
      button("Move Data is never instructions up a line").hasAttribute(
        "disabled",
      ),
    ).toBe(true);
  });

  test("the worker has no opening of its own: the editor says so and points to its brief", async () => {
    await open("agents", "worker");
    expect(text()).toContain("bit sends a worker no opening of its own yet");
    expect(text()).toContain("record_observation");
    click(button("Open the Worker attempt brief"));
    await settle();
    expect(text()).toContain("Worker attempt brief");
    expect(text()).toContain("Sent when");
  });
});

describe("the brief editor (A10 T4)", () => {
  test("Sent when and From → To, no role chip or tools; an empty prompt blocks Save", async () => {
    const { fake } = await open("briefs", "worker-attempt");
    const page = text();
    expect(page).toContain("Sent when A worker claims an intent");
    expect(page).toContain("From → To App → Worker");
    expect(page).not.toContain("Tools this role gets");
    expect(page).toContain("Handoff brief");

    const area = textareas()[0];
    if (area === undefined) throw new Error("no textarea");
    await type(area, "   ");
    expect(text()).toContain("The prompt is empty.");
    expect(saveButton().disabled).toBe(true);

    await type(area, "Test this: {{ V.intent_question }}");
    click(saveButton());
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveBrief");
    const draft = sent?.args[3] as BriefDraft;
    expect(draft.version).toBe(0);
    expect(JSON.stringify(draft.text)).toContain(
      "Test this: {{ V.intent_question }}",
    );
  });
});
