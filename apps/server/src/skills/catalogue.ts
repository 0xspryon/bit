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
import { ROLE_TOOLS, type RoleToolName } from "@bit/prompts";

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

/**
 * How to understand a value that looks encoded, hashed or signed (encv D6). Every worker holds
 * `record_observation`, so every worker is handed it: a value like that turns up in any test,
 * and the short section is what a worker whose intent is about something else reads. A
 * planner names it in `worker_skills` for an intent that takes such a value on, so the
 * worker's brief points at it (`BIT_WORKER_SKILLS`).
 *
 * It is a procedure for one kind of thing a worker notices, not a feature: bit stores what the
 * worker records about the value as it stores any observation — a member of the surface tree
 * and an untested dimension on it.
 */
const DECODE_ENCODED_VALUE: BitSkill = {
  name: "decode-encoded-value",
  description:
    "Use when a cookie, header, parameter or id looks encoded, hashed or signed (base64, JWT, hex, a fixed-length hash): how far to look when your intent is about something else, and how to work out what it holds and whether it can be forged when it is your intent.",
  requiredTools: ["record_observation"],
  body: `# Decoding an encoded value

A value that looks encoded — a long base64 string, three dot-separated base64url parts, a
32- or 40- or 64-character hex string, a value that changes with the account — often holds
something the application trusts: a user id, a role, an email, an expiry. If it can be read
and forged, it is a way to act as someone else.

## If your intent is about something else: the cursory look

Spend at most a few minutes, and **send no request your intent does not need**.

1. Decode it locally, without sending anything: a shell one-liner such as
   \`printf %s 'VALUE' | base64 -d\` (add padding \`=\` to a base64url value; replace
   \`-\` with \`+\` and \`_\` with \`/\`), or \`printf %s 'VALUE' | xxd -r -p\` for hex.
2. Note what you can see: readable JSON, an id, an email, a role, a timestamp; a JWT's
   header (\`alg\`) and claims; or nothing readable.
3. For a hex value of hash length (32 md5, 40 sha1, 64 sha256), hash one or two values you
   already hold for that account — its id, its email, its username — and compare. Do it
   locally.
4. Record one observation that names the value as a member in \`assets[].members\` (e.g.
   \`cookie: session\`, \`query: ref\`) and puts what is still open as an untested dimension
   \`{question, about}\`, \`about\` naming that member. Say what you saw: "base64 JSON holding
   uid 7 for alice; is it trusted unsigned?" Quote the value itself in full: engagement
   credentials are not secret from bit.
5. Return to your intent. Forging, cracking and replaying are another intent's work.

If bit refuses the observation with \`known_questions\`, someone already asked it: drop yours
and resend, as the refusal says.

## If the value is your intent: the full procedure

1. **Collect samples.** The value for each account you hold, and for one account twice
   (after a new login) if you can. What changes between them, and what stays?
2. **Decode** each sample as above. Readable structure (JSON, key=value, a serialised object)
   tells you which field identifies the account.
3. **JWT** (\`xxx.yyy.zzz\`, header with \`alg\`):
   - Read header and claims. Note \`alg\`, \`kid\`, \`sub\`, \`exp\`, any role or id claim.
   - For an HMAC \`alg\` (HS256/384/512), try a small list of weak secrets **offline**
     against the token you hold (\`secret\`, \`changeme\`, the application's name, an
     empty string, any secret the target's files or responses expose). Never brute-force
     against the target.
   - If you find the secret, sign a token whose identifying claim names another account
     **you hold**, send one request with it, and compare with that account's own response.
   - Try \`alg: none\` and a token with its signature removed once each.
4. **Unsigned structure** (base64 JSON, a plain id): change the identifying field to
   another account you hold, re-encode exactly as it was encoded, send one request, compare.
5. **Hash**: work out its input (step 3 of the cursory look) from values you hold. If it is
   a hash of something guessable (an email, a sequential id), compute it for another account
   you hold and use it where the application takes it.
6. **Opaque**: random-looking, changes on every login, no structure, no hash of a known
   value. Say so after the checks above and stop: that is a result, not a failure.

Record what each check showed, with the requests it sent. A value you could forge to act as
another account is a finding: report it as your intent's end asks.

## Never

- Act as an account the operator does not hold, or try credentials against a login.
- Brute-force anything against the target: guessing is done offline, on what you hold.
`,
};

export const BIT_SKILLS: readonly BitSkill[] = [
  CLOSING_A_DRAFT,
  DECODE_ENCODED_VALUE,
];

/** Whether a role holds every tool a skill is for: who is handed it. */
export const heldBy = (skill: BitSkill, role: PromptRole): boolean => {
  const tools: readonly string[] = ROLE_TOOLS[role];
  return skill.requiredTools.every((tool) => tools.includes(tool));
};

/**
 * bit's own skills every worker is handed (encv D6), as the planner's WORKER SKILLS index
 * lists them. A planner may name one in `worker_skills` like an operator's skill: the worker
 * holds it anyway, and the name makes the worker's brief point at it.
 */
export const BIT_WORKER_SKILLS: readonly {
  readonly name: string;
  readonly description: string;
}[] = BIT_SKILLS.filter((skill) => heldBy(skill, "worker")).map((skill) => ({
  name: skill.name,
  description: skill.description,
}));

/** Whether a name is one of {@link BIT_WORKER_SKILLS}. */
export const isBitWorkerSkill = (name: string): boolean =>
  BIT_WORKER_SKILLS.some((skill) => skill.name === name);
