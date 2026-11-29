/**
 * An agent picker's menu rows (A10 T1, bug-forge D; C3): under a Search agents field — no
 * header row since bug-forge C3 — the definitions of that role as Agents lists them — bit's
 * default-named one first, then the rest by name, the current pick checked in its place —
 * each with its description, `default`/`edited`/`custom`, the scan's mark and the file, five in
 * view and the rest scrolling under a fade; then "Open Agents settings…", pinned. A definition whose file is missing, not offered, or whose name two
 * files claim still runs where it is already chosen, so it is listed only when it is the
 * current pick, marked; it is never offered for a new one.
 */
import type { AgentDefinitionView } from "@bit/contracts";
import { builtInAgent } from "@bit/prompts";

import type { MenuItem } from "./components/MenuButton.svelte";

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

/** "Open Agents settings…", pinned under the menu's list (A9 H6), its place on its right. */
export const agentsSettingsItem = (): MenuItem => ({
  id: AGENTS_SETTINGS_ID,
  label: "Open Agents settings…",
  aside: "Target settings › Agents",
});

/** The search field's words, over every definition menu (bug-forge C3, A9 H4/H6, A10 T1). */
export const AGENT_SEARCH = "Search agents";

/** How many definitions show before the list scrolls under a fade (A9 H6). */
export const AGENT_ROWS = 5;
