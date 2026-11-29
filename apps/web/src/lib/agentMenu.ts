/**
 * An agent picker's menu rows (A10 T1, bug-forge D): the definitions of one role as Agents
 * lists them — name, description, `default`/`edited`/`custom`, the scan's mark and the file
 * — then "Open Agents settings…". A definition whose file is missing (or whose name two
 * files claim) still runs where it is already chosen, so it is listed only when it is the
 * current pick, marked; it is never offered for a new one.
 */
import type { AgentDefinitionView } from "@bit/contracts";

import type { MenuItem } from "./components/MenuButton.svelte";

/** The id of the menu's last entry: Target settings › Agents. */
export const AGENTS_SETTINGS_ID = "\u0000settings";

/** The rows for `entries` (one role's definitions), with `current` checked. */
export const definitionItems = (
  entries: readonly AgentDefinitionView[],
  current: string,
): MenuItem[] =>
  entries
    .filter(
      (entry) => (entry.state ?? "loaded") === "loaded" || entry.id === current,
    )
    .map((entry) => ({
      id: entry.id,
      label: entry.id,
      hint: entry.description,
      current: entry.id === current,
      mark:
        entry.state === "file_missing"
          ? "file missing"
          : entry.state === "claimed_twice"
            ? "name claimed twice"
            : (entry.mark ?? undefined),
      badge: entry.label,
      aside: entry.file ?? undefined,
    }));

/** "Open Agents settings…", the menu's last entry. */
export const agentsSettingsItem = (): MenuItem => ({
  id: AGENTS_SETTINGS_ID,
  label: "Open Agents settings…",
  hint: "Target settings › Agents",
});
