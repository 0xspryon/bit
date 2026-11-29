/**
 * An agent picker's rows (A10 T1, bug-forge D): label, mark and file beside each definition,
 * and a definition whose file is missing offered only where it is already the pick.
 */
import { expect, test } from "bun:test";

import type { AgentDefinitionView } from "@bit/contracts";

import { definitionItems } from "../src/lib/agentMenu";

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

test("where it is the current pick it stays listed, marked file missing", () => {
  expect(line(definitionItems(challengers, "boundary"))).toEqual([
    "challenger - default challenger.md",
    "resource-limits new custom resource-limits.md",
    "boundary file missing custom boundary.md current",
  ]);
});
