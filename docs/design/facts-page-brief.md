# Brief — the target Facts page

A design brief, not a spec. Decide the surface; the data model and tools below are settled and are
not open for redesign. Written 2026-11-29 from the operator brainstorm recorded in
`docs/v2-roadmap.md` and the decisions in `DECISIONS.md`.

Read `docs/design/goal-and-planner-flow.md` §1 for the target/goal/intent/attempt model and
`docs/design/flow-a-getting-in.md` for the established look of a target's sections.

---

## 1. What a fact is, and why this page exists

A **fact** is a few sentences about a target that every agent working that target is given,
unconditionally, in a locked prompt block — once the operator has approved it.

Examples of real facts:

- "There are four test accounts: alice@… / …, bob@… / …, …"
- "The app enforces a global limit of 20 requests per second. A 429 means wait 10 seconds; it is
  never evidence that a hypothesis is wrong."
- "Password reset emails reach real users. Do not exercise it."
- "The tenant identifier is the `X-Org` header, not the path segment."

A fact is **a few sentences at most, with any scope stated in the prose** ("on api.example.com, …"). There is no
structured applies-to field.

The properties that drive the design:

1. **Facts belong to the target, not to a goal.** Every goal, planner round and worker on that
   target gets the same approved set. There are no per-role views.
2. **Agents save facts freely; the operator approves them here.** An agent's `register_fact` call
   saves the fact immediately as **pending** and returns at once — nothing waits on the operator.
   A pending fact is shown to no worker or goal agent, including the one that saved it. The
   **planner** sees pending facts marked *unconfirmed* and may create an exploration intent to check
   one; a positive result the triager rules valid approves the fact automatically and links it to
   that intent. A negative or inconclusive check leaves it pending. Otherwise a fact reaches agents
   when the operator approves it on this page.
3. **Approving or editing a fact reaches agents from then on, not mid-attempt.** Facts are
   revisioned. Planner rounds, goal-agent turns and newly started workers get the current set. A
   worker already running keeps the set it started with and is never interrupted; each observation
   records the facts revision it was made under.

Credentials are ordinary facts. Engagement accounts, cookies and API keys are created against bogus
data by the operator and protect nothing: **no masking, no reveal toggle, no secret styling.**

---

## 2. Where it goes

There is **no target overview page** — a target's sections are rail items (`mock.ts`: Goals,
Findings, Observations, Assets, Evidence, Workers, Agent sessions, Blockers, Event log), each its
own URL under `/t/<id>/…`, with an icon from `navGlyphs.ts`.

**Facts is a new rail item** at `/t/<id>/facts`, with a new glyph key. Propose where it sits and how
the rail shows that pending facts are waiting for review (a count is the obvious candidate). Pending
facts block nothing, so this is a "you have things to review" signal, not an alarm.

---

## 3. What the page has to do

In rough priority order:

1. **Read the approved facts** — what every agent on this target is currently being told. Expect
   5–40 facts, one to a few sentences each, occasionally with a short list (logins) underneath.
2. **Review pending facts.** Each shows the sentence, which agent saved it and on what intent and
   goal, and the agent's stated reason and source. The operator can:
   - **approve** it as written;
   - **edit then approve** — the common case when an agent is nearly right;
   - **decline** it, with a required reason.
3. **Write a fact directly.** This is how a new target is seeded before any agent has run. A fact the
   operator writes is approved on save.
4. **Edit and retire an approved fact** — an account disabled, a limit re-measured.

### Declining

The proposing agent is usually gone by the time the operator reviews, so a decline reason is not a
message to that agent. Its value is that the operator often declines *because they know the true
fact*: "I measured 20 req/s" is a decline reason and a fact at the same moment. Offer a second action,
**Decline and write a fact…**, that opens the New fact composer with the reason pre-filled — never
a checkbox, and never create it silently, since many reasons ("too vague", "that's a finding, not a fact") are
not facts. Declined facts leave the page; the decline is recorded in the Event log. **No declined
list on this page.**

### Duplicates

Pending facts are invisible to agents, so several agents can save the same fact before the operator
looks. Design for it: near-identical pending facts should be easy to see together, and approving one
should make it easy to decline its twins.

---

## 4. States to cover

- **Empty.** A new target with no facts. Make clear what belongs here (see §6) rather than showing a
  bare "no facts yet"; this is where the operator seeds accounts and limits.
- **Approved facts only**, the steady state.
- **Approved facts plus several pending**, including near-duplicates.
- **Editing an approved fact.**
- **A pending fact being checked by a planner intent**, and one whose check came back not confirmed.
- **An approved fact confirmed by an intent** (attribution links to the intent).
- **A retired fact.** Decide whether retired facts are visible at all.

---

## 5. Deliberately out of scope

- **A declined-facts list.** Declines go to the Event log.
- **Per-role or per-agent fact views.** Every agent gets every approved fact.
- **An applies-to field.** Scope is stated in the sentence.
- **Secret handling** of any kind — see §1.
- **Knowledge statements.** Agent-written, provisional, searchable claims about the application are
  a separate v2 store (`docs/v2-roadmap.md` §2). This page is facts only.

---

## 6. Copy that has to be right

The page is the operator's main hint about what the store is for, and the same framing goes in the
`register_fact` tool description so agents do not fill the review queue with things that do not
belong.

**Worth storing** — things that cost something to learn, or where a wrong version would be
expensive:

- what only the operator knows (accounts, program correspondence, prior duplicates, measured
  limits, things not to touch);
- what only this app's behaviour reveals and that cost an attempt to find out (which header carries
  the tenant, which host honours the session, that an amount is in cents);
- a distilled claim from the target's own documents, with its quote and link, so every agent reasons
  from the same sentence and the quote survives the page changing.

**Not worth storing** — anything public and stable: how JWTs work, what cache deception is,
methodology, the HTTP spec. It is one search away, and a stored copy rots into something the app
insists on.

---

## 7. Constraints

- Tablet width and up. Phone layout is not a requirement (`AGENTS.md`).
- Reuse the existing shell and list patterns rather than introducing new furniture.
- Facts are plain prose, possibly with a short list. No rich text editor.

## 8. Questions worth raising back

- Is a read-only view of the exact locked block agents receive useful, so the operator can see what a
  worker actually sees?
