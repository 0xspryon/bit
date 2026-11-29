/**
 * An agent picker's menu rows (A10 T1, bug-forge D): a header row naming the role, its count
 * and its `role:` value, then the definitions of that role as Agents lists them — bit's
 * default-named one first, then the rest by name, the current pick checked in its place —
 * each with its description, `default`/`edited`/`custom`, the scan's mark and the file; then
 * "Open Agents settings…". A definition whose file is missing, not offered, or whose name two
 * files claim still runs where it is already chosen, so it is listed only when it is the
 * current pick, marked; it is never offered for a new one.
 */
import type { AgentDefinitionView } from "@bit/contracts";
import { builtInAgent, roleSpec } from "@bit/prompts";

import type { MenuHeading, MenuItem } from "./components/MenuButton.svelte";

/** A definition's warning mark in a picker, by where its file stands. */
const STATE_MARKS: Partial<Record<string, string>> = {
  file_missing: "file missing",
  file_not_offered: "not offered",
  claimed_twice: "name claimed twice",
};

/** The entries a picker lists: offered ones and the current pick, in Agents' order. */
const listed = (
  entries: readonly AgentDefinitionView[],
  current: string,
): AgentDefinitionView[] =>
  entries
    .filter(
      (entry) => (entry.state ?? "loaded") === "loaded" || entry.id === current,
    )
    .toSorted(
      (a, b) =>
        Number(builtInAgent(b.id) !== undefined) -
          Number(builtInAgent(a.id) !== undefined) || a.id.localeCompare(b.id),
    );

/** The menu's header row (A10 T1): "Challenger 5 · role: challenger". */
export const definitionHeading = (
  role: AgentDefinitionView["role"],
  entries: readonly AgentDefinitionView[],
  current: string,
): MenuHeading => ({
  label: roleSpec(role).label,
  count: listed(entries, current).length,
  aside: `role: ${role}`,
});

/** The id of the menu's last entry: Target settings › Agents. */
export const AGENTS_SETTINGS_ID = "\u0000settings";

/** The rows for `entries` (one role's definitions), with `current` checked. */
export const definitionItems = (
  entries: readonly AgentDefinitionView[],
  current: string,
): MenuItem[] =>
  listed(entries, current).map((entry) => ({
    id: entry.id,
    label: entry.id,
    hint: entry.description,
    current: entry.id === current,
    mark: STATE_MARKS[entry.state ?? "loaded"] ?? entry.mark ?? undefined,
    warn: STATE_MARKS[entry.state ?? "loaded"] !== undefined,
    badge: entry.label,
    aside: entry.file ?? undefined,
  }));

/** "Open Agents settings…", the menu's last entry. */
export const agentsSettingsItem = (): MenuItem => ({
  id: AGENTS_SETTINGS_ID,
  label: "Open Agents settings…",
  hint: "Target settings › Agents",
});
