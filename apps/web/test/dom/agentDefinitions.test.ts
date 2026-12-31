/**
 * Target settings › Agents (A10 T2–T8, bug-forge D): the agent definitions folder, the
 * definitions bit holds by role with their label and marks, the status line, the files not
 * offered, Refresh and a new path, a file-missing row's Delete and its dialog (and no Delete
 * on a row whose file is there), the help panel's name check, and one definition read-only
 * with its real tools and the three parts of what bit sends.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { ROLE_TOOLS } from "@bit/prompts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  agentDetailView,
  agentFolderView,
  loadedAgent,
  ok,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode = document.body): string =>
  (root.textContent ?? "").replace(/\s+/g, " ").trim();

const button = (name: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>("button")].find(
    (each) => text(each) === name,
  );
  if (found === undefined) throw new Error(`no button '${name}'`);
  return found;
};

const rowOf = (name: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>("li.row")].find(
    (each) => text(each.querySelector(".name") ?? each) === name,
  );
  if (found === undefined) throw new Error(`no row '${name}'`);
  return found;
};

const open = async (fake: FakeServer) => {
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  mounted.push(mountInto(Target, { app }));
  app.openTargetSettings("agents");
  await settle();
  await settle();
  return app;
};

const boundary = loadedAgent(
  {
    name: "boundary",
    role: "challenger",
    description: "Tests each draft at its limits.",
  },
  {
    state: "file_missing",
    usedBy: ["Goal defaults · planner chain", "2 goals · planner chain"],
    usedByShort: "Goal defaults · 2 goals",
  },
);

const folderWith = (targetId: string) =>
  agentFolderView({
    targetId,
    folder: "/home/me/agents",
    agents: [
      ...agentFolderView().agents.map((agent) =>
        agent.name === "main-agent"
          ? { ...agent, label: "edited" as const }
          : agent,
      ),
      boundary,
      loadedAgent(
        { name: "resource-limits", role: "challenger", description: "Limits." },
        { mark: "new" },
      ),
      loadedAgent(
        { name: "timing", role: "challenger", description: "Races steps." },
        { mark: "changed" },
      ),
    ],
    summary: {
      new: 1,
      changed: 1,
      fileMissing: 1,
      claimedTwice: 0,
      notOffered: 1,
    },
    problems: [
      {
        file: "scanner.md",
        problem:
          "role 'scanner': a role is importer, goal, main, challenger, worker, triager or butler",
      },
    ],
  });

describe("Target settings › Agents (A10, bug-forge D)", () => {
  test("lists the definitions by role with label, marks and file, the status chips, and the files not offered", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    await open(fake);
    const input = document.querySelector<HTMLInputElement>(
      "input[aria-label='Agent definitions folder']",
    );
    expect(input?.value).toBe("/home/me/agents");
    const page = text();
    expect(page).toContain(
      "Since the last scan 1 new 1 changed 1 file missing 1 not offered",
    );
    expect(text(rowOf("main-agent"))).toBe(
      "main-agent Reads the briefing and every stage's drafts, closes the round and promotes its intents. edited main-agent.md",
    );
    expect(text(rowOf("resource-limits"))).toBe(
      "resource-limits new Limits. custom resource-limits.md",
    );
    expect(text(rowOf("timing"))).toBe(
      "timing changed Races steps. custom timing.md",
    );
    expect(text(rowOf("boundary"))).toContain(
      "boundary file missing boundary.md · Used by Goal defaults · 2 goals · they run on the stored text",
    );
    expect(page).toContain(
      "1 file not offered · pickers don't list them. Fix the file, then Refresh.",
    );
    expect(page).toContain(
      "scanner.md role 'scanner': a role is importer, goal, main, challenger, worker, triager or butler",
    );
    expect(
      [...document.querySelectorAll(".group-head")].map((head) => text(head)),
    ).toEqual([
      "Importer 1 role: importer",
      "Goal agent 1 role: goal",
      "Planner main agent 1 role: main",
      "Butler 1 role: butler",
      "Challenger 4 role: challenger",
      "Worker 1 role: worker",
      "Triager 1 role: triager",
      "Report reviewer 1 role: report_reviewer",
      "Main agent evaluator 1 role: main_evaluator",
      "Worker evaluator 1 role: worker_evaluator",
    ]);
  });

  test("Delete… is offered only on a file-missing row: inline and in its menu; a loaded row's menu has it disabled, with the hint to remove the file first", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    await open(fake);
    expect(rowOf("boundary").querySelector(".inline-delete") === null).toBe(
      false,
    );
    expect(rowOf("timing").querySelector(".inline-delete") === null).toBe(true);
    click(
      rowOf("timing").querySelector<HTMLElement>(
        "button[aria-haspopup='menu']",
      ) ?? document.body,
    );
    await settle();
    const items = () =>
      [...document.querySelectorAll("[role^='menuitem']")].map(
        (item) =>
          `${text(item)}${item.hasAttribute("disabled") ? " [disabled]" : ""}`,
      );
    expect(items()).toEqual([
      "Open definition",
      "Copy file path",
      "Delete… Remove the file from the folder first. Delete is offered once bit sees the file missing. [disabled]",
    ]);
    expect(
      [...document.querySelectorAll("[role^='menuitem']")]
        .map((item) => item.getAttribute("title") ?? "")
        .at(-1),
    ).toBe(
      "Remove the file from the folder first. Delete is offered once bit sees the file missing.",
    );
    // Close it before the next one opens.
    click(
      rowOf("timing").querySelector<HTMLElement>(
        "button[aria-haspopup='menu']",
      ) ?? document.body,
    );
    await settle();
    click(
      rowOf("boundary").querySelector<HTMLElement>(
        "button[aria-haspopup='menu']",
      ) ?? document.body,
    );
    await settle();
    expect(items()).toEqual(["Open definition", "Copy file path", "Delete…"]);
  });

  test("the delete dialog names every place and deletes on confirm; a refusal names the settings and offers only Close", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    // The answer keeps the row, so the refusal below can open on it too.
    fake.onDeleteAgent = (_b, targetId) => ok(folderWith(targetId));
    fake.onAgentDeletePlan = (_b, _t, name) =>
      ok({
        name,
        role: "challenger",
        state: "file_missing",
        file: `${name}.md`,
        folder: "/home/me/agents/agents",
        deletable: true,
        otherTargets: [],
        places: [
          {
            where: "Goal defaults · Planner chain",
            what: "The Challenger 1 row is dropped. New goals start without it.",
          },
        ],
        refusal: null,
      });
    await open(fake);
    click(
      rowOf("boundary").querySelector<HTMLElement>(".inline-delete") ??
        document.body,
    );
    await settle();
    await settle();
    const dialog = () =>
      text(
        document.querySelector("[role='dialog']") ??
          document.createElement("div"),
      );
    expect(dialog()).toContain("Delete boundary?");
    // The heading as A10 T7b draws it: the name in mono, the chips inline (fix 1, N1).
    expect(
      text(
        document.querySelector("[role='dialog'] header") ??
          document.createElement("div"),
      ),
    ).toBe("Delete boundary? Challenger file missing");
    expect(
      text(
        document.querySelector("[role='dialog'] header h2 .mono") ??
          document.createElement("div"),
      ),
    ).toBe("boundary");
    expect(dialog()).toContain(
      "bit removes boundary from its database. Its file is already gone from /home/me/agents/agents; nothing on disk changes.",
    );
    // No other target reads this folder: no line naming them.
    expect(dialog()).not.toContain("Other targets that read this folder");
    expect(dialog()).toContain(
      "Goal defaults · Planner chain The Challenger 1 row is dropped. New goals start without it.",
    );
    click(button("Delete boundary"));
    await settle();
    await settle();
    expect(
      fake.calls
        .filter((call) => call.method === "deleteAgent")
        .map((call) => String(call.args[2])),
    ).toEqual(["boundary"]);
    expect(document.querySelector("[role='dialog']") === null).toBe(true);

    fake.onAgentDeletePlan = (_b, _t, name) =>
      ok({
        name,
        role: "main",
        state: "file_missing",
        file: `${name}.md`,
        folder: "/home/me/agents/agents",
        deletable: true,
        otherTargets: [],
        places: [],
        refusal: {
          reason: "Deleting it would leave these settings with no main agent.",
          places: [
            { where: "Goal defaults · Main agent", what: "Uses main-agent." },
          ],
        },
      });
    await app_askDelete(fake, "boundary");
    expect(dialog()).toContain("Can't delete boundary");
    expect(dialog()).toContain(
      "Refused · no default to fall back to Goal defaults · Main agent Uses main-agent.",
    );
    expect(
      [...document.querySelectorAll("[role='dialog'] button")]
        .map((each) => text(each))
        .filter((each) => each !== ""),
    ).toEqual(["Close"]);
  });

  test("the dialog names the other targets reading the same folder (A10 T7b)", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    fake.onAgentDeletePlan = (_b, _t, name) =>
      ok({
        name,
        role: "challenger",
        state: "file_missing",
        file: `${name}.md`,
        folder: "/home/me/agents/agents",
        deletable: true,
        otherTargets: ["other_target"],
        places: [],
        refusal: null,
      });
    await open(fake);
    click(
      rowOf("boundary").querySelector<HTMLElement>(".inline-delete") ??
        document.body,
    );
    await settle();
    await settle();
    expect(
      text(
        document.querySelector("[role='dialog']") ??
          document.createElement("div"),
      ),
    ).toContain(
      "Other targets that read this folder (other_target) will show it as file missing too.",
    );
  });

  test("a plan for a file still in the folder says so first, before any refusal of a setting (fix 1, M1)", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    fake.onAgentDeletePlan = (_b, _t, name) =>
      ok({
        name,
        role: "worker",
        state: "file_not_offered",
        file: `${name}.md`,
        folder: "/home/me/agents/agents",
        deletable: false,
        otherTargets: [],
        places: [],
        refusal: {
          reason: "Deleting it would leave these settings with no worker.",
          places: [
            { where: "Goal defaults · Default worker", what: "Uses worker." },
          ],
        },
      });
    await open(fake);
    click(
      rowOf("boundary").querySelector<HTMLElement>(".inline-delete") ??
        document.body,
    );
    await settle();
    await settle();
    const said = text(
      document.querySelector("[role='dialog']") ??
        document.createElement("div"),
    );
    expect(said).toContain("boundary is not deleted");
    expect(said).toContain(
      "boundary.md is still in /home/me/agents/agents, so bit does not delete boundary: bit never deletes a file. Remove the file from the folder first. Delete is offered once bit sees the file missing.",
    );
    expect(said).not.toContain("Refused");
  });

  test("a file still in the folder but broken is not offered, never missing: its name is not struck, its reason is shown, and Delete stays disabled (fix 1, M1)", async () => {
    const fake = new FakeServer();
    const broken = loadedAgent(
      { name: "edges", role: "challenger", description: "Edges." },
      {
        state: "file_not_offered",
        usedBy: ["Goal defaults · planner chain"],
        usedByShort: "Goal defaults",
      },
    );
    fake.onAgentFolder = (_b, targetId) =>
      ok(
        agentFolderView({
          targetId,
          agents: [...agentFolderView().agents, broken],
          summary: {
            new: 0,
            changed: 0,
            fileMissing: 0,
            claimedTwice: 0,
            notOffered: 1,
          },
          problems: [
            {
              file: "edges.md",
              problem: "the front matter is not valid YAML: unexpected end",
            },
          ],
        }),
      );
    await open(fake);
    const row = rowOf("edges");
    expect(text(row)).toContain(
      "edges not offered edges.md · not offered: the front matter is not valid YAML: unexpected end",
    );
    expect(text(row)).toContain(
      "Used by Goal defaults · it runs on the text loaded",
    );
    expect(row.querySelectorAll(".struck").length).toBe(0);
    expect(row.querySelector(".inline-delete") === null).toBe(true);
    expect(text()).toContain("Since the last scan 1 not offered");
    expect(text()).not.toContain("file missing");
    click(
      row.querySelector<HTMLElement>("button[aria-haspopup='menu']") ??
        document.body,
    );
    await settle();
    const del = [...document.querySelectorAll("[role^='menuitem']")].at(-1);
    expect(
      `${del === undefined ? "" : text(del)}:${String(del?.hasAttribute("disabled"))}`,
    ).toBe(
      "Delete… Remove the file from the folder first. Delete is offered once bit sees the file missing.:true",
    );
  });

  test("the intro says Delete never touches files; the old layout's top-level files are said to be ignored, in one line", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) =>
      ok(
        agentFolderView({
          targetId,
          ignoredFiles: ["worker-old.md", "racer.md"],
        }),
      );
    await open(fake);
    expect(text()).toContain(
      "Point other targets at the same folder to share its definitions. Delete in bit never touches files, so a shared folder stays safe.",
    );
    expect(
      [...document.querySelectorAll("[data-testid='ignored-files']")].map(
        (line) => `${text(line)} | ${line.getAttribute("title") ?? ""}`,
      ),
    ).toEqual([
      "2 .md files directly in /work/acme/agent_definitions are ignored: definitions belong in agents/. | worker-old.md, racer.md",
    ]);
  });

  test("Refresh scans again; a typed path is scanned with Refresh; a scan in flight says Checking…", async () => {
    const fake = new FakeServer();
    let scanning = false;
    fake.onAgentFolder = (_b, targetId) =>
      ok(agentFolderView({ targetId, scanning }));
    await open(fake);
    click(button("Refresh"));
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "refreshAgents"),
    ).toHaveLength(1);
    const input = document.querySelector<HTMLInputElement>(
      "input[aria-label='Agent definitions folder']",
    );
    if (input === null) throw new Error("no path field");
    input.value = "/srv/defs";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Refresh"));
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "setAgentFolder")?.args[2],
    ).toBe("/srv/defs");
    scanning = true;
    const app = await open(fake);
    void app;
    expect(text()).toContain(
      "Checking the folder… · the list below stays in use until it ends",
    );
    expect(text()).toContain("Checking…");
  });

  test("Add a definition opens the help panel: the name is checked as it is typed, against the rule and the names held", async () => {
    const fake = new FakeServer();
    await open(fake);
    click(button("Add a definition"));
    await settle();
    const name = document.querySelector<HTMLInputElement>(".panel input.name");
    if (name === null) throw new Error("no name field");
    const check = () =>
      text(document.querySelector(".panel .check") ?? document.body);
    for (const [typed, said] of [
      [
        "Bad Name",
        "a name is a–z, 0–9 and hyphens, at most 64, with no hyphen first or last",
      ],
      [
        "worker",
        "worker is taken: bit holds a definition of that name. Pick another, or both files are not offered.",
      ],
      [
        "pagination-caps",
        "pagination-caps is free. bit offers it after the next Refresh.",
      ],
    ] as const) {
      name.value = typed;
      name.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(check()).toBe(said);
    }
    expect(text(document.querySelector(".panel pre") ?? document.body)).toBe(
      '--- name: pagination-caps role: challenger description: "What it looks for, in one line." --- The agent\'s standing instructions, in your words. bit appends it to the system prompt, as written.',
    );
    expect(
      [...document.querySelectorAll(".panel .role .mono")].map((each) =>
        text(each),
      ),
    ).toEqual([
      "importer",
      "goal",
      "main",
      "butler",
      "challenger",
      "worker",
      "triager",
      "report_reviewer",
      "main_evaluator",
      "worker_evaluator",
    ]);
  });

  test("a definition opens read-only: its file, the role's real tools, Used by; What bit sends shows the three parts", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    fake.onAgentDetail = (_b, _t, name) =>
      ok(
        agentDetailView(name, {
          agent: { ...boundary },
          path: "/home/me/agents/agents/boundary.md",
          body: "BOUNDARY body.",
          comments: ["Seeded by bit. This file is yours: bit never edits it."],
        }),
      );
    const app = await open(fake);
    click(
      rowOf("boundary").querySelector<HTMLElement>("a.row-link") ??
        document.body,
    );
    await settle();
    await settle();
    expect(app.openAgentName).toBe("boundary");
    expect(app.agentHref("boundary")).toBe(
      "/t/acme-corp/settings/agents/boundary",
    );
    const page = text();
    expect(page).toContain("boundary Challenger custom file missing");
    expect(page).toContain("/home/me/agents/agents/boundary.md");
    expect(page).toContain(
      "# Seeded by bit. This file is yours: bit never edits it.",
    );
    expect(page).toContain("BOUNDARY body.");
    expect(
      [...document.querySelectorAll(".side .tool")].map((each) => text(each)),
    ).toEqual([...ROLE_TOOLS.challenger]);
    expect(page).toContain(
      "Used by Goal defaults · planner chain2 goals · planner chain",
    );
    // Delete… in the header: its file is missing, so it is enabled.
    expect(
      [...document.querySelectorAll<HTMLButtonElement>(".head button")]
        .filter((each) => text(each) === "Delete…")
        .map((each) => `${each.className}:${String(each.disabled)}`),
    ).toEqual([expect.stringMatching(/^delete(\s|:)/)]);
    click(button("What bit sends"));
    await settle();
    const parts = [...document.querySelectorAll(".part .part-title")].map(
      (each) => text(each),
    );
    expect(parts).toEqual([
      "System prompt",
      "Opening message",
      "The task, read with read_task",
    ]);
    expect(text(document.querySelector(".part") ?? document.body)).toContain(
      "BOUNDARY body.",
    );
    expect(text()).toContain('<bit_message kind="planner-challenger">');
    expect(text()).toContain("/ 320,000");
  });

  test("a definition whose file is in the folder: the header's Delete… is disabled, its title saying to remove the file first; the footer says bit never edits or deletes it", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) => ok(folderWith(targetId));
    const app = await open(fake);
    app.openAgent("timing");
    await settle();
    await settle();
    expect(
      [...document.querySelectorAll<HTMLButtonElement>(".head button")]
        .filter((each) => text(each) === "Delete…")
        .map((each) => `${String(each.disabled)} | ${each.title}`),
    ).toEqual([
      "true | Remove the file from the folder first. Delete is offered once bit sees the file missing.",
    ]);
    expect(text()).toContain(
      "Read-only · bit never deletes this file, and edits it only to bring it up to bit's newer default while it is exactly as bit seeded it.",
    );
  });
});

/** Opens the delete dialog for `name` on the already mounted page. */
const app_askDelete = async (fake: FakeServer, name: string) => {
  void fake;
  const row = rowOf(name);
  click(
    row.querySelector<HTMLElement>("button[aria-haspopup='menu']") ??
      document.body,
  );
  await settle();
  const del = [
    ...document.querySelectorAll<HTMLElement>("[role^='menuitem']"),
  ].find((each) => text(each) === "Delete…");
  if (del === undefined) {
    // A loaded row offers no Delete: open it the way a missing row would.
    throw new Error(`no Delete… for ${name}`);
  }
  click(del);
  await settle();
  await settle();
};
