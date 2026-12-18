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
    "Use when a cookie, header, parameter, field or id looks encoded, hashed or signed (base64, hex, a JWT, a fixed-length hash, an opaque token): the short look any worker takes on its way, and the full procedure when understanding that value is your intent.",
  requiredTools: ["record_observation"],
  body: `# Decoding an encoded value

## When to use it

A value looks encoded, hashed or signed: a long base64 or base64url string, three
dot-separated base64url parts (a JWT), a 32-, 40- or 64-character hex string, a value that
differs between accounts or between logins. Such a value often holds something the
application trusts — a user id, a role, an email, an expiry — and when it can be read and
forged, it is a way to act as someone else. A cookie a script stored for you counts too:
read the jar whole or the response's \`Set-Cookie\` headers, because a jar file marks an
HttpOnly cookie with a leading \`#\` that a comment filter hides.

- **Your intent is about something else:** take only the short look below, then return to
  your intent.
- **Your intent is to understand this value:** follow the whole procedure.

## The short look (any worker, on the way)

At most three tool calls on the value, all local: you send nothing to the target for it.

1. Decode it once: \`printf %s 'VALUE' | base64 -d\` (for base64url first replace \`-\` with
   \`+\` and \`_\` with \`/\`, and pad with \`=\` to a multiple of four), \`xxd -r -p\` for hex,
   or URL-decoding. For a JWT, decode the first two parts.
2. For a hex value of hash length (32 MD5, 40 SHA-1, 64 SHA-256), hash the two or three
   obvious inputs you already hold for that account — its id, its email, the object's id —
   and compare.
3. Put what you saw in the observation you record for your intent: name the value's
   member in the assets entry of the request that carried it (\`cookie: session\`,
   \`query: ref\`, \`body: user.id\`, or \`response body: avatar\` for one its response
   returned; add that request with relation \`used\` if your observation does not list
   it), and add an untested dimension about it that says what you saw: \`{ question:
   "session is base64 JSON holding uid 7 for alice: is it trusted unsigned?", about:
   "cookie: session" }\`. Quote the value in full: engagement credentials are made for the
   audit, and bit keeps them as sent.

Then return to your intent. If bit answers \`known_questions\`, someone already asked: drop
your duplicate and send again as the answer says.

## Before you start (the full procedure)

- From the target's facts: the accounts you may use, the in-scope host, any rate limit,
  and anything they say about guessing secrets. Never use an account the facts do not list.
- Read the observations your intent is anchored on and the question it addresses: they
  name the member, where it was seen and what the short look found.
- Collect samples: the value for each account you hold, and for one account twice (a new
  login, or two requests in sequence). What changes between them, and what stays the same?

## Steps

1. **Identify the encoding.** Alphabet and length: base64 (\`+/=\`), base64url (\`-_\`), hex,
   URL encoding, a JWT (\`xxx.yyy.zzz\`), a compressed blob (\`H4sI\` is gzip in base64, \`eJ\`
   is zlib). Decode; when the result is itself encoded, decode again, layer by layer.
2. **Structured blob** (JSON, key=value, a serialised object): find the field that names
   the account or the object. Change that one field to another account you hold, re-encode
   exactly as it was encoded (same layers, same padding), send one request with it, and
   compare with that account's own response.
3. **JWT.** Read the header and the claims: \`alg\`, \`kid\`, \`sub\`, \`exp\`, any id or role
   claim.
   - Send it once with the signature removed and once with \`alg: none\`. Accepted means it
     is not verified.
   - \`kid\` that looks like a path or a key name: note it, try nothing against files.
   - For an HMAC \`alg\` (HS256/384/512), try a small wordlist **offline** against the
     token you hold: the common weak secrets (\`secret\`, \`changeme\`, \`password\`,
     \`123456\`, the application's name, an empty string, any secret the target's files or
     responses expose), a few hundred entries at most, never a generated or brute-forced
     space. This is allowed unless an operator fact forbids it, because it sends nothing
     to the target. Sending guesses to the target is not: that needs a fact that allows it.
   - With a verified-signature bypass or the secret: swap the identifying claim for another
     account you hold, send one request, compare.
4. **Hash.** Match its length to MD5, SHA-1 or SHA-256. Hash the inputs you hold — id,
   email, username, the object's id — plain, lowercased, and with the obvious formats
   (\`email\`, \`id:email\`). Stop after those: if none matches, say the input is unknown. If
   one matches, compute it for another account you hold and use it where the application
   takes it.
5. **Predictability.** Compare two values issued in sequence, or to two accounts: a
   counter, a timestamp, a shared prefix that grows. Say whether the next one could be
   guessed. Three samples are enough: when none of those shows, it cannot be guessed from
   what a client sees. Do not try to recover a random generator's state or brute-force a
   seed or a clock: that is not this skill.
6. **Opaque.** Random-looking, different on every issue, no structure after decoding, no
   hash of a known input. Stop after the steps above: that is a result, not a failure.
   Never invent a structure. Record it as **one** observation, not one per check, whose
   \`result_line\` is the words "no structure found" and nothing else. What you sampled
   and checked goes in its interpretation, not in that line. Its outcome follows the rule
   below: "no structure found" supports a claim that the value cannot be read or forged
   from what a client sees, and does not support a claim that it can.

## What to record

One observation per thing you established, citing the requests that show it: what the
value encodes, how it is made where you know, and whether you could forge, swap or
predict it — with the request sent with the altered value and the
response that shows whose data came back.

The outcome says whether your intent's claim held — what a yes to its question asserts —
never whether you found a weakness. Record the claim as your intent states it, in its own
direction. A value you could forge or swap to act as another account you hold supports a
claim that it can be forged or swapped, and refutes a claim that it is bound to its
account: positive for the first, negative for the second, with the same requests cited.
Either way report it as your intent's end asks; the planner follows a forgeable value up
with a finding intent.

## Do not

- Act as an account the operator does not hold, or try credentials against a login.
- Guess or brute-force anything against the target unless a fact allows it: guessing is
  offline, on what you hold, from a small list.
- Send more than a few altered requests: one per hypothesis is the claim.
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
