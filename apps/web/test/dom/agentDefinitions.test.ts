/**
 * Target settings › Agents (goal port slice F): the agent definitions folder, the agents
 * loaded from it, the files it refused, Refresh, and a new path.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, agentFolderView, ok } from "../fakeServer";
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

describe("Target settings › Agents (goal port slice F)", () => {
  test("shows the folder, the loaded agents by role with their file, and the files not offered with why", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) =>
      ok(
        agentFolderView({
          targetId,
          folder: "/home/me/agents",
          agents: [
            ...agentFolderView().agents,
            {
              name: "racer",
              role: "worker",
              description: "Races two requests.",
              file: "racer.md",
            },
          ],
          problems: [
            {
              file: "bad.md",
              problem: "role 'hacker' is not one of bit's roles",
            },
          ],
        }),
      );
    await open(fake);
    const input = document.querySelector<HTMLInputElement>("input.path");
    expect(input?.value).toBe("/home/me/agents");
    const page = text();
    expect(page).toContain("Agent definitions folder");
    expect(page).toContain("racer Races two requests. racer.md");
    expect(page).toContain("1 file is not offered");
    expect(page).toContain("bad.md role 'hacker' is not one of bit's roles");
    // The target's own folder is named when another is in use.
    expect(page).toContain("/work/acme/agent_definitions");
    expect(page).not.toContain("Briefs");
  });

  test("Refresh reads the folder again; a new path is loaded with its own button, and an unreadable folder says why", async () => {
    const fake = new FakeServer();
    fake.onSetAgentFolder = (_b, targetId, folder) =>
      ok(
        agentFolderView({
          targetId,
          folder,
          error: `'${folder}' does not exist. The agents below are the set loaded before.`,
        }),
      );
    await open(fake);
    click(button("Refresh"));
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "refreshAgents"),
    ).toHaveLength(1);
    const input = document.querySelector<HTMLInputElement>("input.path");
    if (input === null) throw new Error("no path field");
    input.value = "/nowhere";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Load this folder"));
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "setAgentFolder")?.args[2],
    ).toBe("/nowhere");
    expect(text()).toContain(
      "'/nowhere' does not exist. The agents below are the set loaded before.",
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  test("a role with no agent loaded says sessions needing it are refused by name", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) =>
      ok(
        agentFolderView({
          targetId,
          agents: agentFolderView().agents.filter(
            (agent) => agent.role !== "challenger",
          ),
        }),
      );
    await open(fake);
    expect(text()).toContain(
      "None loaded. Sessions that need a challenger are refused by name until one is.",
    );
  });

  test("an importer takes 'an' (goal port D1)", async () => {
    const fake = new FakeServer();
    fake.onAgentFolder = (_b, targetId) =>
      ok(
        agentFolderView({
          targetId,
          agents: agentFolderView().agents.filter(
            (agent) => agent.role !== "importer",
          ),
        }),
      );
    await open(fake);
    expect(text()).toContain(
      "None loaded. Sessions that need an importer are refused by name until one is.",
    );
    expect(text()).not.toContain("a importer");
  });
});
