# Review — A11 Facts design

Review of canvas page **A11 Facts** (frames F1–F6) against `docs/design/facts-page-brief.md` and the
operator decisions made after the brief was written. 2026-11-29.

**Verdict: close to done.** The page follows the brief closely and gets the important things right:
- nothing waits on the operator;
- pending facts are reviewed when convenient;
- *Edit and approve* is the main action;
- credentials are shown in plain text;
- there is no applies-to field, no declined list and no retired list;
- the empty state teaches what belongs in the store.

The points below are adjustments, not a redesign.

---

## Must change

### 1. Show the rate-limit correction, and make it the *right* correction

F3 shows Worker 2's pending fact: *"…429 Too Many Requests and should be treated as blocked."* That
sentence is the misreading operator facts exist to prevent: a 429 means wait and retry, never "this
is blocked" or "this hypothesis is wrong". F4's note says the fact "has just been approved, corrected
to the true numbers", but no frame shows the corrected text.

Add the approved, corrected fact to the Approved tab in F4 (or a small inset). It should read along
these lines: *"api.bit-demo.test allows about 5 requests a second. A 429 carries Retry-After: 10:
wait and retry. A 429 is never evidence that access is denied or that a hypothesis is wrong."*
This is the page's best demonstration of why *Edit and approve* exists, so show it.

### 2. Replace the "save my reason as a fact" checkbox with a second button

F4 shows the trap itself. The most common decline is a duplicate, the box is ticked by default, and
the operator has to remember to untick it, or *"Same as the fact just approved"* becomes a fact that
every agent reads.

There is a second problem. A decline reason is written for the log, but a fact is written for
agents, and the two rarely read the same.

Replace the checkbox with two actions in the decline box:
- **Decline** — logs the reason, nothing else.
- **Decline and write a fact…** — declines, then opens the New fact composer (F6) with the reason
  pre-filled, so the operator rewrites it as a sentence for agents before saving.

This removes the default-on footgun and makes sure no fact skips the composer.

### 3. Keep the source on approved facts

On the Pending tab each card has *Why it's saved* and *Source* (obs-231, the request, the 422). Once
approved, an agent-saved fact keeps only "Saved by Worker 1 · intent · attempt". The source is half
the point of the store: when a fact is later doubted, the operator needs the observation that showed
it.

Keep a compact source on approved agent facts, e.g. `· from obs-231`, linked, in the attribution
line. The full *Why it's saved* text can stay on the pending card only.

### 4. Make the copy about who gets the change accurate

F4 and F6 say *"every agent on this target is given it before its next write"*. That is no longer
the model (operator decision, 2026-11-29): a running worker keeps the facts it started with and is
never interrupted by a new one. Planners get the current set at their next round, the goal agent at
its next message, and every worker started afterwards gets it. Suggested wording for all three places
(approve, edit, retire):

> New planner rounds, goal-agent turns and workers get it from now on. Workers already running keep
> the facts they started with.

---

## Should change

### 5. Allow selecting several pending facts and declining them together

The brief asked for duplicates to be easy to clear, and the design chose no dedupe UI. Similarity
detection isn't needed: a checkbox per pending card plus **Decline selected**, with one reason,
covers the realistic case of three workers saving the same rate limit. Approving still happens one
fact at a time.

### 6. Shorten the subtitle once facts exist

The three-sentence subtitle is right on the empty state (F1) and heavy on every later visit. In
F2–F6, cut it to one line, e.g. *"What every agent on this target is told, word for word."*, and
keep *What belongs here* as the link to the full explanation.

### 7. Name the goal in attribution

An intent title alone ("Can an admin void another account's invoice?") is ambiguous once a target
has several goals. Add the goal to the attribution line on pending cards and approved facts:
`Worker 1 · <goal> · <intent> · Attempt 2`.

### 8. Make the "keeps working" line true when the worker has finished

*"Nothing waits on this; Worker 3 keeps working."* becomes false once the attempt ends, which is
usually the case by review time. Use *"Nothing waited on this."* or show the attempt's state
(*running* / *finished*).

### 9. Add one tablet-portrait frame

The pending card (F3/F4) is the densest state: three actions, a source line, attribution, a reason
box. Show it at 768 px wide so the action row's wrapping is a design decision rather than an
accident.

---

## Leave as designed

- Facts in the Investigation group right after Goals, with a plain muted count. Endorsed.
- Retire with a one-line confirmation and no restore. The Event log holds the history.
- Search in the header.
- The list being the locked block, word for word, with no separate preview.

---

## Operator decisions (2026-11-29) the page must now reflect

- **Planner-confirmed facts: adopted.** The planner sees pending facts, marked unconfirmed, and can
  create an exploration intent linked to one to confirm it. A positive result the triager rules valid
  approves the fact automatically and links it to that intent. The page needs:
  - a third attribution form on approved facts, *"confirmed by \<intent\> · \<goal\>"*, linked,
    alongside *written by you* and *approved by you*;
  - a *"being checked by \<intent\>"* state on a pending card, with approve/edit/decline still
    available (the operator can always decide first; the intent then just records an observation);
  - the line *"given to no agent, not even the one that saved it"* becomes *"given to no worker; the
    planner sees it as unconfirmed and may check it"*;
  - a negative or inconclusive check does **not** decline the fact; the card shows *"checked by
    \<intent\>: not confirmed"* and stays pending for the operator.
- **A few sentences, not one.** Keep the copy as designed ("a few sentences, with any scope in the
  prose").
- **A decline reason is required.** The Decline button is disabled until a reason is written; the
  bulk **Decline selected** takes one reason for all of them.
