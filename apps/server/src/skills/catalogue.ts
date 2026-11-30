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
 *
 * These are bit's own, bundled and not editable. The operator's skills are files in a
 * target's agent definitions folder (findings loop F3; `@bit/contracts`' `skillFiles.ts`),
 * handed by role and by intent (`sessionSkills.ts`); none of them may take a name used here.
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

/**
 * How to write a `close_draft` reason (thin briefing D5): the writing rule, for the one role
 * that writes one. The reading rule — a closure closes that exact question for that reason —
 * is in the round protocol every planner reads, and the tool's own description repeats the
 * short form; this is the longer how-to, read only when the main agent is about to close.
 */
const CLOSING_A_DRAFT: BitSkill = {
  name: "closing-a-draft",
  description:
    "Use before calling close_draft: how to write a closure reason that closes only this draft.",
  requiredTools: ["close_draft"],
  body: `# Closing a draft

A closure says: attempts already in the graph answer this draft's question, so it is not
run. Every later round reads your reason as closing **this draft's question only, for this
reason** — so a vague or broad reason quietly closes directions nobody tested.

## Before you call close_draft

1. Read each attempt you will cite (\`read_attempt\`) in this round. Note exactly what it
   tested: which actor or account, which endpoint or flow, which method and inputs, which
   environment, and what it observed.
2. Put the draft's question beside them. Do the attempts answer *that* question, or only a
   neighbouring one (another actor, another endpoint, another condition)? If only a
   neighbouring one, do not close: promote the draft or leave it.

## What to write

- **attempt_ids**: only the attempts that answer the question, never every related one.
- **conditions**: the conditions those attempts tested under, concretely — e.g. "partner
  account, \`GET /api/invoices/{id}\`, lab tenant, read-only".
- **reason**: one or two sentences that
  1. cite the attempts and the exact conditions they tested,
  2. say why those attempts answer **this** draft's question, and
  3. name what the closure **does not cover**: other actors, endpoints, methods, conditions
     the draft could be read as reaching.

A good reason:

> att_12 and att_15 requested other tenants' invoice ids as a partner account on
> GET /api/invoices/{id} and got 403 each time, which answers whether a partner can read
> another tenant's invoices there. It does not cover customer accounts, the PDF export
> endpoint, or write methods.

## Never

- A generic reason: "not promising", "covered", "already tested", "duplicate", "low value".
  It is refused when it is under four words, and misleading when it is not.
- A reason that closes more than the cited attempts tested.
- Citing an attempt you have not read this round (it is refused).

## What a closure is not

A closure is **not a test result**: nothing ran for this draft, and nothing about the target
is recorded by it. It credits you, and the operator can reopen it.
`,
};

export const BIT_SKILLS: readonly BitSkill[] = [CLOSING_A_DRAFT];
