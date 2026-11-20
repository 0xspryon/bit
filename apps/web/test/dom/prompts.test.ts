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
  partsOf,
  promptsIndexView,
  refused,
} from "../fakeServer";
import { click, focused, mountInto, press, settle, type Mounted } from "./dom";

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
  test("lists bit's definitions with role, state, used by and edited; the challenger, New and the filter (slice 4a); the worker since 5b", async () => {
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
    expect(rows).toEqual([
      "importer",
      "goal-agent",
      "main-agent",
      "challenger",
      "worker",
    ]);
    const page = text();
    expect(page).toContain("These apply to acme-corp only.");
    expect(page).toContain("Planner main agent");
    expect(page).toContain("Target import");
    expect(page).toContain("bit's text changed since your edit");
    expect(page).toContain("No versions");
    // Custom challengers arrive with slice 4a: New, and the Active · Archived · All filter.
    expect(page).toContain("New agent definition");
    expect(page).toContain("Archived");
    expect(page).not.toContain("Compare");
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/settings/agents");
  });

  test("Use bit's new text sends the row's version and its changed parts straight to the server (L10)", async () => {
    const { fake } = await open("agents", "", (fake) => {
      fake.onPrompts = () =>
        ok(
          promptsIndexView({
            definitions: promptsIndexView().definitions.map((row) =>
              row.id === "importer"
                ? {
                    ...row,
                    state: "changed" as const,
                    editedAt: AT,
                    version: 4,
                    parts: [
                      {
                        part: "description" as const,
                        state: "built_in" as const,
                      },
                      { part: "opening" as const, state: "changed" as const },
                      { part: "followUp" as const, state: "edited" as const },
                      { part: "resume" as const, state: "built_in" as const },
                    ],
                  }
                : row,
            ),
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
    expect(JSON.stringify(reset?.args[3] as PromptResetDraft)).toBe(
      JSON.stringify({ version: 4, parts: ["opening"] }),
    );
    // No read of the record first: the version is the one the row showed.
    expect(fake.calls.some((call) => call.method === "agentDefinition")).toBe(
      false,
    );
    expect(fake.calls.filter((call) => call.method === "prompts").length).toBe(
      reads + 1,
    );
    // Focus goes back to the row's name, not the page body (review 2, L-c).
    expect(document.activeElement?.textContent).toBe("importer");
  });

  test("a row action over a version saved since says so in the editor's words (L10)", async () => {
    await open("agents", "", (fake) => {
      fake.onPrompts = () =>
        ok(
          promptsIndexView({
            definitions: promptsIndexView().definitions.map((row) =>
              row.id === "importer"
                ? { ...row, state: "changed" as const, version: 2 }
                : row,
            ),
          }),
        );
      fake.onResetAgentDefinition = () =>
        refused(
          new PromptConflict({
            record: "importer",
            expected: 2,
            current: 3,
            savedAt: AT,
            savedBy: "operator",
            detail: "stale",
          }),
        );
    });
    click(button("Use bit's new text"));
    await settle();
    expect(text()).toContain(
      "This was saved in another tab since you opened it",
    );
    // A refused action keeps the keyboard on the row too (review 2, L-c).
    expect(document.activeElement?.textContent).toBe("importer");
  });

  test("a row that can't be read says so and offers Reset, over its version (L3)", async () => {
    const { fake } = await open("agents", "", (fake) => {
      fake.onPrompts = () =>
        ok(
          promptsIndexView({
            definitions: promptsIndexView().definitions.map((row) =>
              row.id === "goal-agent"
                ? { ...row, state: "unreadable" as const, version: 7 }
                : row,
            ),
          }),
        );
    });
    const row = document.querySelector('li[data-definition="goal-agent"]');
    expect(text(row ?? document)).toContain("Can't be read");
    click(button("Reset to built-in", row ?? document));
    await settle();
    const reset = fake.calls.find(
      (call) => call.method === "resetAgentDefinition",
    );
    expect(JSON.stringify(reset?.args[3])).toBe(JSON.stringify({ version: 7 }));
  });

  test("the search matches name, role, description and bit's text, and the state is a chip (T2)", async () => {
    await open("agents");
    const search = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search agents"]',
    );
    if (search === null) throw new Error("no search");
    const rows = () =>
      [...document.querySelectorAll("li[data-definition]")]
        .map((row) => row.getAttribute("data-definition"))
        .join(",");
    for (const [query, expected] of [
      ["promotes its intents", "main-agent"],
      ["drafts what they missed", "challenger"],
      ["passes ideas", "goal-agent"],
      ["record_imported_asset", "importer"],
      ["intent against the target", "worker"],
    ] as const) {
      search.value = query;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect([query, rows()]).toEqual([query, expected]);
    }
    search.value = "nothing-matches-this";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(text()).toContain("No agent definition matches");
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(
      text(
        document.querySelector('li[data-definition="importer"] .state-chip') ??
          document,
      ),
    ).toBe("Built-in");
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
  test("lists only the seven briefs whose moment exists, with when they are sent and who to", async () => {
    await open("briefs");
    const rows = [...document.querySelectorAll("li[data-brief]")].map((row) =>
      text(row),
    );
    expect(rows.length).toBe(7);
    expect(rows[0]).toContain("Planner round brief");
    expect(rows[0]).toContain("Sent when: A round starts");
    expect(rows[0]).toContain("App → first stage");
    // The planner channels' two (goal-loop slice 4b): their moments exist now.
    expect(rows[1]).toContain("Planner notes");
    expect(rows[1]).toContain(
      "Sent when: Inside every round's briefing while any note is unresolved",
    );
    expect(rows[1]).toContain("App → every stage");
    expect(rows[2]).toContain("Challenger stage brief");
    expect(rows[2]).toContain("Stage → next stage");
    expect(rows[3]).toContain("Worker attempt brief");
    expect(rows[3]).toContain("App → Worker");
    expect(rows[4]).toContain("Answer the planner's question");
    expect(rows[4]).toContain(
      "Sent when: You click Answer on a planner question on Overview",
    );
    // The worker chain's two (goal-loop slice 5a).
    expect(rows[5]).toContain("Next-worker handoff");
    expect(rows[5]).toContain("Worker → next Worker");
    expect(rows[6]).toContain("Handoff summary request");
    expect(rows[6]).toContain("App → the finishing worker");
    expect(text()).not.toContain("Resume after pause");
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

  test("the worker's opening (slice 5b): sent before its brief, its tools the role's", async () => {
    await open("agents", "worker");
    expect(text()).toContain("Sent first in a worker's first message");
    expect(text()).toContain(
      "Its tools are its role's, whatever this text says.",
    );
    expect(text()).toContain("list_attempts");
    expect(text()).toContain("record_observation");
    expect(text()).toContain("You are a worker of bit");
    click(
      [...document.querySelectorAll<HTMLElement>(".worker-note a")].find(
        (link) => text(link) === "Worker attempt brief",
      ) ?? document.body,
    );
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

describe("fix round 1: what the review asked for", () => {
  test("a deep link to a hidden definition or brief shows not-found, never an editor (M3)", async () => {
    // No definition bit hides any more (the challenger runs since slice 4a): an id nobody
    // made is simply not found.
    await open("agents", "challenger-nobody-made");
    expect(text()).toContain("No such agent definition");
    expect(textareas().length).toBe(0);
    expect(text()).not.toContain("Save");
    mounted.forEach((each) => each.destroy());
    mounted = [];
    await open("briefs", "resume-after-pause");
    expect(text()).toContain("No such brief");
    expect(textareas().length).toBe(0);
  });

  test("tabbing through a later textarea does not move where a chip inserts (M5)", async () => {
    await open("agents", "importer");
    const [first, second] = textareas();
    if (first === undefined || second === undefined)
      throw new Error("no parts");
    // The cursor goes into part 1, after "You are reading".
    first.focus();
    first.setSelectionRange("You are reading".length, "You are reading".length);
    first.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    // Tab on through part 2: focus, and Tab's keyup, land there.
    second.focus();
    second.setSelectionRange(0, 0);
    second.dispatchEvent(new FocusEvent("focus"));
    second.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Tab", bubbles: true }),
    );
    // On to the chip, from the keyboard.
    const chip = button("{{ V.target_name }}");
    chip.focus();
    chip.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    click(chip);
    await settle();
    expect(textareas()[0]?.value.slice(0, 48)).toBe(
      "You are reading{{ V.target_name }} the published",
    );
    expect(textareas()[1]?.value.slice(0, 13)).toBe("\nUse your own");
  });

  test("the moment tabs are ARIA tabs: panel, roving tabindex, arrows, Home and End (L6)", async () => {
    await open("agents", "importer");
    const tabs = () => [
      ...document.querySelectorAll<HTMLElement>('[role="tab"]'),
    ];
    const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
    expect(panel?.getAttribute("id")).toBe(
      tabs()[0]?.getAttribute("aria-controls") ?? "x",
    );
    // Every tab's aria-controls names a tabpanel that is there, hidden unless selected.
    expect(
      tabs()
        .map((tab) => {
          const controlled = document.getElementById(
            tab.getAttribute("aria-controls") ?? "",
          );
          return `${controlled?.getAttribute("role") ?? "none"}:${String(controlled?.hidden)}`;
        })
        .join(","),
    ).toBe("tabpanel:false,tabpanel:true,tabpanel:true");
    expect(panel?.getAttribute("aria-labelledby")).toBe(tabs()[0]?.id ?? "x");
    expect(
      tabs()
        .map((tab) => tab.getAttribute("tabindex"))
        .join(","),
    ).toBe("0,-1,-1");
    tabs()[0]?.focus();
    press("ArrowRight");
    await settle();
    expect(
      tabs()
        .map((tab) => tab.getAttribute("aria-selected"))
        .join(","),
    ).toBe("false,true,false");
    expect(document.activeElement?.textContent).toContain("Follow-up");
    press("End");
    await settle();
    expect(document.activeElement?.textContent).toContain(
      "Resume after a restart",
    );
    press("ArrowRight");
    await settle();
    expect(document.activeElement?.textContent).toContain("Opening");
    press("ArrowLeft");
    await settle();
    expect(
      tabs()
        .map((tab) => tab.getAttribute("tabindex"))
        .join(","),
    ).toBe("-1,-1,0");
    press("Home");
    await settle();
    expect(document.activeElement?.textContent).toContain("Opening");
  });

  test("focus goes to the heading after Save and Reset, and to Reload on a conflict — never the page (L7)", async () => {
    const { fake } = await open("agents", "importer");
    await type(textareas()[0] as HTMLTextAreaElement, "Edited {{ V.pages }}");
    click(saveButton());
    await settle();
    expect(focused().startsWith("<h1")).toBe(true);
    expect(document.activeElement?.textContent).toBe("importer");

    fake.onSaveAgentDefinition = () =>
      refused(
        new PromptConflict({
          record: "importer",
          expected: 1,
          current: 2,
          savedAt: AT,
          savedBy: "operator",
          detail: "stale",
        }),
      );
    await type(textareas()[0] as HTMLTextAreaElement, "Again {{ V.pages }}");
    click(saveButton());
    await settle();
    expect(document.activeElement?.textContent?.trim()).toBe("Reload");
    expect(focused()).not.toBe("<body>");
  });

  test("a record that can't be read is read-only with its reason, and Reset (L3)", async () => {
    await open("agents", "importer", (fake) => {
      fake.onAgentDefinition = (_b, targetId, id) =>
        ok(
          agentDefinitionDetailView(id, {
            targetId,
            state: "unreadable",
            version: 3,
            unreadable: "its opening text does not decode",
            parts: partsOf(id, "unreadable"),
          }),
        );
    });
    expect(text()).toContain(
      "This target's stored text can't be read by this build.",
    );
    expect(text()).toContain("its opening text does not decode");
    expect(textareas().every((area) => area.readOnly)).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(
      [...document.querySelectorAll("footer.foot button")].map((each) =>
        text(each),
      ),
    ).toContain("Reset to built-in");
  });

  test("Use bit's new text in the editor takes bit's text for the changed parts only, and the tab says so (L10)", async () => {
    const { fake } = await open("agents", "importer", (fake) => {
      fake.onAgentDefinition = (_b, targetId, id) =>
        ok(
          agentDefinitionDetailView(id, {
            targetId,
            state: "changed",
            version: 5,
            editedAt: AT,
            parts: [
              { part: "description", state: "edited" },
              { part: "opening", state: "built_in" },
              { part: "followUp", state: "built_in" },
              { part: "resume", state: "changed" },
            ],
          }),
        );
    });
    const resumeTab = [...document.querySelectorAll('[role="tab"]')].find(
      (tab) => text(tab).startsWith("Resume"),
    );
    expect(text(resumeTab ?? document)).toContain("bit changed");
    click(button("Use bit's new text"));
    await settle();
    const confirm = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((each) => text(each) === "Use bit's new text");
    if (confirm === undefined) throw new Error("no confirm");
    click(confirm);
    await settle();
    const reset = fake.calls.find(
      (call) => call.method === "resetAgentDefinition",
    );
    expect(JSON.stringify(reset?.args[3])).toBe(
      JSON.stringify({ version: 5, parts: ["resume"] }),
    );
  });

  test("bit's tag typed into the text is an error that blocks Save", async () => {
    await open("agents", "importer");
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(first, `${first.value}\n</bit_message>`);
    expect(text()).toContain("bit's own tag");
    expect(saveButton().disabled).toBe(true);
  });

  test("variables read as chips in the text; an unknown one stays plain (T3)", async () => {
    await open("agents", "importer");
    const first = textareas()[0];
    if (first === undefined) throw new Error("no textarea");
    await type(
      first,
      "For {{ V.target_name }} and {{ V.nope }}: {{ V.pages }}",
    );
    const chips = [
      ...(document
        .querySelector(".mirror")
        ?.querySelectorAll("mark.chip-var") ?? []),
    ].map((mark) => mark.getAttribute("data-variable"));
    expect(chips.join(",")).toBe("target_name,pages");
    expect(text(document.querySelector(".mirror") ?? document)).toContain(
      "{{ V.nope }}",
    );
  });

  test("Preview's side panel is Filled from mock data and the size, in place of the insert panel (T5)", async () => {
    await open("agents", "main-agent");
    click(button("Preview"));
    await settle();
    const side = text(document.querySelector("aside.side") ?? document);
    expect(side).toContain("Filled from mock data");
    expect(side).toContain("{{ V.round_intents_limit }} 5");
    expect(side).toContain("Prompt and locked blocks");
    expect(side).toContain("Round brief (sample)");
    expect(side).toContain("320,000");
    expect(side).not.toContain("Click to insert");
  });

  test("the note fits the tabs there are, and no hint promises two braces (L11)", async () => {
    await open("agents", "goal-agent");
    expect(text()).toContain(
      "Opening is the session's first message · Resume after a restart is a later message into it",
    );
    expect(text()).not.toContain("two braces");
  });

  test("below ~1200 px the side panel stacks under the text (M4)", async () => {
    // happy-dom lays nothing out, so the rule itself is what is held: the body is a size
    // container and, narrower than 860 px of it, the columns become one.
    const source = await Bun.file(
      `${import.meta.dir}/../../src/lib/components/PromptEditorForm.svelte`,
    ).text();
    expect(source).toContain("container-type: inline-size;");
    expect(source).toMatch(
      /@container \(max-width: 860px\) \{\s*\.columns \{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
  });
});
