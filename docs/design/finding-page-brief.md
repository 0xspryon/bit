# Finding page — design brief

A design brief, not a spec. Companion to `findings-list-brief.md` (read its §1 first) and
`goal-page-intent-kinds-brief.md`. 2026-11-30.

---

## 1. What this page holds

One finding, at `/t/<id>/findings/<finding-id>`. Everything the operator needs to decide whether to
report it, and to check that the report says only what the evidence shows.

How a finding comes to exist, because the page shows the traces of each step:

1. A planner creates a **finding intent**: a claim, plus **markers** declared before any testing —
   what must be _present_, what must be _absent_, and a _negative control_ that proves the test
   setup works. It links the **exploration intents** whose observations suggested the claim.
2. A worker tests it, exports **proofs** (raw request/response files) to disk, and submits a
   **report** with a present/absent result per marker and the requests it cites.
3. Inside that submission a **triager** agent checks the marker results against the cited
   requests, then a **report reviewer** agent checks every claim in the report against the proofs.
   The reviewer can return the report to the worker with what is missing; the worker resubmits.
4. On acceptance the finding (revision 1) and its report are stored. The report is a **draft for
   the operator**, not a submission to a program.

After that the finding can gain revisions: the planner qualifies it (`limitations`, supporting
observations), a **verification intent** re-runs the markers, or the operator withdraws it.

## 2. What the operator does here

1. **Read the claim, impact and limitations** at the current revision.
2. **Check the markers**: each declared marker with its result, and the negative control.
3. **Read the report draft** and copy it out. Plain prose/markdown; no editor.
4. **Read the reviewer's notes**: what it changed, what it could not match to a proof, and whether
   it flagged the report _needs your attention_ (it does this after three returns without
   agreement).
5. **Open the proofs.** Files on disk, each tied to a request id; show path, the request line
   (`GET /api/v2/… → 200`) and the worker's note. Opening one shows the raw request and response.
   They contain cookies and tokens in plain text; these are engagement test credentials, so **no
   masking**.
6. **Trace it back**: the finding intent, the attempt that proved it, the linked exploration
   intents and their observations — possibly from another goal.
7. **See the history**: one line per revision — number, date, what changed, who changed it (a
   worker's verification, the planner, the operator). Any old revision can be opened read-only.
8. **Verify** — create a verification intent that re-runs the markers. Then see it running, and its
   result as a new revision.
9. **Withdraw**, with a required reason. A withdrawn finding stays visible to agents, with the
   reason, so they do not re-create it. No un-withdraw in v1.

## 3. States to cover

- **Fresh**: revision 1, report current, never verified.
- **Reviewer flagged**: _needs your attention_, with the notes that say why.
- **Report stale**: the planner added a limitation at revision 3; the report was written from 2.
  Show what changed between them. (Regenerating the report is not designed here — see §4.)
- **Being verified**, then **reproduced**, **not reproduced**, and **inconclusive** with its typed
  reason (rate-limited, missing account, …).
- **Withdrawn**, with the reason.
- **A long history** (6+ revisions) and an old revision opened read-only.
- **Proofs missing on disk** (the folder was moved): the proof row stays, marked missing.
- **Linked observations from a goal that has ended.**

## 4. Deliberately out of scope

- Editing the report or the finding in the page.
- Regenerating a stale report (a later slice). Show staleness only.
- Submitting to a program, severity scoring, CVSS.
- A proof-of-concept script. Proofs are captured requests, nothing executable.
- Merging duplicates.

## 5. Copy that has to be right

- Marker results read as observations, not verdicts: _"Present: response contains another
  account's invoice id"_, _"Negative control held: own account returns 200, logged-out returns 401"_.
- **Not reproduced ≠ fixed** (see the list brief §6). Add a standing line under a _not reproduced_
  result: _"A failed reproduction is not proof of a fix. Check the test conditions before
  concluding."_
- Verify button: say what it does — _"Starts a verification intent that re-runs these markers."_
- Withdraw dialog: _"Agents keep seeing this finding as withdrawn, with your reason, so they do not
  raise it again."_

## 6. Constraints

- Tablet width and up. The page has four heavy blocks (claim + markers, report, proofs, history);
  show how they stack at 768 px.
- Reuse the record/detail patterns from the observation and attempt views; attempts link to the
  A12 worker transcript.

## 7. Questions worth raising back

- Report and proofs side by side on wide screens, so a claim can be checked against a proof without
  scrolling?
- Is the revision history a rail down the side or a section at the bottom?
