# Goal page — intent kinds, results and triage states — design brief

A design brief for **additions to A9 (Goal page)**, not a new page. Companions:
`findings-list-brief.md`, `finding-page-brief.md`, `facts-page-brief.md`. 2026-11-30.

---

## 1. What changed underneath

Until now every intent was the same thing: a question, worked by a chain of workers, answered by
observations. Intents now have a **kind**, and the kind decides what "done" produces.

| Kind             | Made by                             | What it produces                                                                                         |
| ---------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Exploration**  | planner                             | Observations — knowledge. Loose criteria. This is today's intent.                                        |
| **Finding**      | planner, from exploration intents   | A finding, or "not confirmed". Declares markers up front and links the exploration intents it builds on. |
| **Fact check**   | planner, from a pending fact        | Approves that fact, or leaves it pending as "not confirmed".                                             |
| **Verification** | planner or operator, from a finding | A new revision of that finding: reproduced / not reproduced / inconclusive.                              |

Three more things the page must now show:

- **Observations are always knowledge.** A worker on any kind may record them, and they are listed
  as before. The _result_ of a finding, fact-check or verification intent is a separate thing and is
  not an observation.
- **Triage.** A positive is checked by a triager agent while the worker waits. It can be _valid_,
  _dismissed_ (the worker is told why and may fix its evidence, up to three times), or
  _triage pending_ (it could not be checked). **An intent with a triage-pending positive stays
  open.**
- **Inconclusive has a typed reason**: rate-limited, missing account, precondition unreachable,
  tooling failure, out of time, triage dismissed, other.

## 2. What the operator needs to see on the goal page

### On an intent row and its detail

1. **Its kind**, at a glance, in the Intents list. Four kinds; exploration is by far the most
   common and should be the quiet default.
2. **What it is tied to**: a finding intent → its linked exploration intents and, once confirmed,
   its finding (F-12); a fact check → the fact; a verification → the finding. All links.
3. **A finding intent's markers**: present, absent, negative control — visible before any worker
   runs, and with a result per marker afterwards.
4. **Its settled state**, which differs by kind:
   - exploration: as today;
   - finding: _confirmed → F-12_, or _not confirmed · markers absent · 2 workers_ (the worker count
     matters: one worker saying "absent" is weaker than three), or _inconclusive_ + reason;
   - fact check: _fact approved_ / _not confirmed_;
   - verification: the result, linking to the finding's new revision.
5. **Which worker skills the planner exposed** to this intent (a short list of names).

### On an observation

6. **`→ F-12`** on an exploration observation that a finding intent has used, so it is clear the
   lead has been taken up.
7. **The typed reason** on an inconclusive observation.
8. **Triage state** on a positive: valid, dismissed (with the triager's reason), or triage pending.

### Triage pending — the one place the operator must act

9. A **triage-pending card** on the intent: what could not be checked and why (Caido unreachable,
   cited request not found, timed out, triager failed), with **Re-triage**, **Mark valid** and
   **Dismiss**. Dismiss needs a reason. bit does not retry on its own, so this card is the only way
   forward; it must be discoverable from the goal page's top level (a count or a filter), not only
   inside the intent.
10. **Dismissed triage records** under the attempt that produced them: each dismissal with the
    triager's reason, in order, so the operator can see a worker being corrected.

### Reading across goals

11. A goal can **read from other goals** on the target. The link is **one-way** (the other goal does
    not see this one) and **permanent** (it cannot be removed — say so where it is chosen; links can be added later in goal settings). On the
    goal page, show which goals it reads from, and show their intents and observations as a
    **read-only** section, clearly not this goal's own. (The picker in the new-goal dialog belongs
    to A8; include it if convenient.)

### Proposed intents — side-quests waiting for the operator

12. A planner that sees something outside its goal's objective does not run it. It **proposes an
    intent**: a question and why it matters. No worker picks it up. The operator **approves** it
    (it becomes an ordinary open intent in this goal) or **declines** it with a reason. On approval, hint that the goal's definition should be widened
    to cover the side-quest (with a link to edit it); the hint does not block the approval. These need
    a visible place on the goal page and a count the operator notices, alongside triage pending:
    both are "waiting for you" items.

## 3. States to cover

- An Intents list with all four kinds, in the usual mix (mostly exploration).
- A finding intent: before any worker; running; _report returned by reviewer, worker fixing_;
  confirmed; not confirmed by one worker and by three; inconclusive.
- A positive observation in each triage state.
- An intent held open by triage pending, and its card with each of the four causes.
- An attempt with two dismissals followed by a valid result.
- A fact-check intent, both outcomes.
- A verification intent created by the operator from the finding page, both running and settled.
- A goal reading from two other goals, one of them ended.
- Two proposed intents waiting, one being approved, one being declined with a reason; a declined
  proposal afterwards (still listed, quietly, so it is clear why it never ran).

## 4. Deliberately out of scope

- Creating intents by hand from this page, except Verify (which starts on the finding page).
- Changing an intent's kind. It is fixed at creation.
- Editing markers after creation.
- Bug-class counts or coverage percentages anywhere on the page.
- The worker transcript itself (A12) — a separate brief covers the new tool rows there.

## 5. Copy that has to be right

- Kinds, as shown: **Exploration**, **Finding**, **Fact check**, **Verification**. One word or two;
  no icons-only encoding.
- _Not confirmed_ (finding intent) is not _negative_ (exploration). Use different words: an
  exploration answers a question; a finding intent fails to confirm a claim.
- _Triage pending_ says nothing waits on the worker: _"Could not be checked: Caido was unreachable.
  The worker has finished. Re-triage, or decide yourself."_
- Mark valid: _"You are confirming this without the triager."_ Dismiss: _"The intent reopens for the
  next worker, with your reason."_

## 6. Constraints

- Tablet width and up. The intent row gains a kind and a link; show it at 768 px without wrapping
  the question to three lines.
- Extend A9's existing rows, chips and detail panes; do not introduce a second list style.

## 7. Questions worth raising back

- Is kind a chip on the row, a leading glyph plus word, or a grouping of the list?
- Does the triage-pending count belong on the goal's header, the Intents tab, or the rail?
- Should source-goal intents be mixed into the Intents list (marked) or sit in their own section?
