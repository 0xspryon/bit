/**
 * An agent picker's rows (A10 T1, bug-forge D): label, mark and file beside each definition,
 * and a definition whose file is missing offered only where it is already the pick.
 */
import { expect, test } from "bun:test";

import type { AgentDefinitionView } from "@bit/contracts";

import {
  AGENT_ROWS,
  AGENT_SEARCH,
  AGENTS_SETTINGS_ID,
  agentsSettingsItem,
  definitionItems,
} from "../src/lib/agentMenu";

const challengers: AgentDefinitionView[] = [
  {
    id: "challenger",
    role: "challenger",
    description: "d",
    label: "default",
    mark: null,
    file: "challenger.md",
    state: "loaded",
  },
  {
    id: "resource-limits",
    role: "challenger",
    description: "r",
    label: "custom",
    mark: "new",
    file: "resource-limits.md",
    state: "loaded",
  },
  {
    id: "boundary",
    role: "challenger",
    description: "b",
    label: "custom",
    mark: null,
    file: "boundary.md",
    state: "file_missing",
  },
];

const line = (items: ReturnType<typeof definitionItems>) =>
  items.map((item) =>
    [
      item.label,
      item.mark ?? "-",
      item.badge ?? "-",
      item.aside ?? "-",
      item.current === true ? "current" : "",
    ]
      .join(" ")
      .trim(),
  );

test("a file-missing definition is not offered for a new pick", () => {
  expect(line(definitionItems(challengers, "challenger"))).toEqual([
    "challenger - default challenger.md current",
    "resource-limits new custom resource-limits.md",
  ]);
});

test("where it is the current pick it stays listed in its place, marked file missing; the rows keep Agents' order (fix 1, N2)", () => {
  expect(line(definitionItems(challengers, "boundary"))).toEqual([
    "challenger - default challenger.md",
    "boundary file missing custom boundary.md current",
    "resource-limits new custom resource-limits.md",
  ]);
  // The current pick is not moved first: bit's default-named one leads, then by name.
  expect(
    definitionItems(challengers, "resource-limits").map((item) => item.id),
  ).toEqual(["challenger", "resource-limits"]);
});

test("a definition whose file is in the folder but not offered is marked so, as a warning, only where it is the pick (fix 1, M1)", () => {
  const entries: AgentDefinitionView[] = [
    ...challengers,
    {
      id: "edges",
      role: "challenger",
      description: "e",
      label: "custom",
      mark: null,
      file: "edges.md",
      state: "file_not_offered",
    },
  ];
  expect(definitionItems(entries, "challenger").map((item) => item.id)).toEqual(
    ["challenger", "resource-limits"],
  );
  expect(
    definitionItems(entries, "edges")
      .filter((item) => item.id === "edges")
      .map((item) => `${item.mark ?? "-"}:${String(item.warn)}`),
  ).toEqual(["not offered:true"]);
});

test("no header row since bug-forge C3: the menu is a search field, the rows and Open Agents settings… pinned", () => {
  expect(AGENT_SEARCH).toBe("Search agents");
  expect(AGENT_ROWS).toBe(5);
  expect(agentsSettingsItem()).toEqual({
    id: AGENTS_SETTINGS_ID,
    label: "Open Agents settings…",
    aside: "Target settings › Agents",
  });
});
