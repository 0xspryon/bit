/**
 * bit's own skills (thin briefing D6): guidance an agent opens when it is about to use one of
 * its tools, bundled with the server and written to `<root>/skills/` by `skillStore.ts`.
 *
 * **What belongs in a skill, and what does not** (D3): a skill carries how to do one thing
 * well, read only when the agent is about to do it. A rule an agent needs every round goes in
 * its role protocol (the system prompt), never here: a skill is listed by name — on a Claude
 * Code instance with many skills, by name **only** (measured, Task 7) — and an agent may not
 * open it.
 *
 * **Who gets which**: a session is handed a skill when its role holds every tool the skill
 * names in {@link BitSkill.requiredTools} (`@bit/prompts`' `ROLE_TOOLS`), so a skill about a
 * tool never reaches a role that cannot call it. The role list stays the one place that
 * decides authority; this list only follows it.
 */
import type { PromptRole } from "@bit/contracts";
import type { RoleToolName } from "@bit/prompts";

export interface BitSkill {
  /**
   * Lowercase, hyphenated, at most 64 characters (the Agent Skills rule both harnesses
   * follow). The folder name and the `SKILL.md` name; Claude Code lists it as
   * `bit-<name>:<name>`, Pi as `<name>`.
   */
  readonly name: string;
  /** One line, at most 1024 characters: when to open it. */
  readonly description: string;
  /** The bit tools a role must hold to be handed this skill; at least one. */
  readonly requiredTools: readonly RoleToolName<PromptRole>[];
  /** The `SKILL.md` body after the front matter, Markdown. */
  readonly body: string;
}

export const BIT_SKILLS: readonly BitSkill[] = [];
