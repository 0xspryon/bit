# A13 Findings, A14 Finding, A9b Goal page — design review

Reviewed against `findings-list-brief.md`, `finding-page-brief.md`, `goal-page-intent-kinds-brief.md`
and the decisions in `bit-plans/findings-loop/plan.md`. 2026-11-30.

**Verdict: all three are close to done and follow their briefs.** The copy rules are kept
throughout (_not reproduced_ never reads as fixed, _stale_ is not an error, _not confirmed_ is not
_negative_, nothing is masked, no un-withdraw). What follows is mostly places where the boards show
something bit cannot know, or where they got ahead of a decision.

Items marked **(operator)** need the operator's answer before the designer acts; they are collected
at the end.

---

## A13 Findings

### Must change

1. **A stale report must not count as "needs you" while nothing can be done about it.** L3 counts
   _report behind the finding_ among the four that need the operator, and sorts it first. But
   regenerating a report is out of scope, so that row can never be cleared: the rail count would
   stay raised for good. Show the stale state exactly as drawn, but leave it out of the count, the
   sort and the summary line until a regenerate action exists. **(operator)**

### Should change

2. **Say how a row stops needing you.** _Not reproduced_ and _inconclusive_ stay counted until the
   finding is verified again or withdrawn. One line in the L3 note, and ideally in the summary line's
   tooltip, so the count does not read as stuck.
3. **L1's pipeline, step 4**, reads "Triage and review" as two steps after proof. In the build they
   run together when the worker submits its report. The wording is fine; just do not draw them as
   separate stages with separate counts.

### Leave as designed

Flat list, needs-attention then newest; withdrawn dimmed in place with the reason; _Show withdrawn_
on by default; no row actions; the rail count in the muted style; duplicates left to the operator;
the 768 px fold.

---

## A14 Finding

### Must change

1. **P4 "Re-running now · 2 of 3 requests sent".** bit never talks to the proxy and hears from a
   worker only when it reports, so it cannot count requests in flight. Keep _Re-running now_ on each
   marker; drop the progress count.
2. **P4d's list of reasons** ("missing account, session expired, target unreachable, out of quota")
   is not the fixed list. Use the real one: rate-limited, missing account, precondition
   unreachable, tooling failure, out of time, triage dismissed, other.
3. **P7 "Verify still works, since it captures new proofs."** Whether a verification writes proof
   files is undecided **(operator)**. Until it is, say only that Verify still works.
4. **P2 "What it changed".** The notes show the reviewer removing and rewording sentences. Whether
   the reviewer edits the report or only returns it to the worker is undecided **(operator)**. If it
   only returns, this block becomes _What the worker changed at the reviewer's request_, and _What
   it could not match to a proof_ stays as drawn.

### Should change

5. **Proofs path.** The board shows one folder per finding (`…/proofs/F-6/`). The plan has the
   worker write proofs into its attempt folder. A per-finding folder is the better thing to show the
   operator **(operator)**; the path text should then be whatever the build really uses, not a
   placeholder.
6. **P4 "One verification at a time"** and **P9 "A running verification stops"** are new rules the
   board introduces. Both are sensible and are being added to the plan; no change to the board.
7. **P4c "Test conditions".** Good, and worth keeping prominent. It will be the worker's own reason
   text from the end of its attempt, so allow for a paragraph, not one line.

### Leave as designed

Sticky header with the three status cells; claim and markers side by side; report beside proofs
with citations that highlight the proof row; history as a bottom section with read-only old
revisions; the _Never "Fixed"_ standing line; withdraw as a normal (not red) action with a required
reason; proofs missing on disk; the 768 px stack.

---

## A9b Goal page — intent kinds

### Must change

1. **K3b shows only one report state.** The report goes through: received → being triaged → being
   reviewed → returned (n of 3) → accepted. Add the two missing ones the operator can meet:
   - _Report under review_ (the worker is waiting; nothing is asked of anyone);
   - **Review failed** — the review crashed three times. This one needs the operator: a card in the
     triage-pending card's shape with **Re-run**, **Accept** and **Return**, listed under _Waiting
     for you_ and counted with the other two.
2. **K5 obs-209: a dismissed positive drawn as "+ Positive".** It "never counted", as the note says,
   so it should not carry the positive chip. Either a _Dismissed_ chip in place of _Positive_, or
   keep dismissed records out of the Observations list and show them only under their attempt
   (K7). **(operator)**
3. **K7 "A third dismissal ends the attempt Inconclusive · triage dismissed."** The attempt does not
   end: the worker is told to record that claim as inconclusive and carries on. Reword: _After a
   third dismissal the worker records it as Inconclusive · triage dismissed._
4. **K8 copy.** _"every agent on this target is given it from its next turn"_ should be the agreed
   wording: _"New planner rounds, goal-agent turns and workers get it from now on. Workers already
   running keep the facts they started with."_ And a pending fact can be _edited, approved or
   declined_, not _retired_ (only approved facts are retired).
5. **K8 vs A11 wording.** K8 says _approved by a fact check_; the Facts brief says _confirmed by
   \<intent\>_. Pick one and use it on both boards. Suggested: _Confirmed by \<intent\> · \<goal\>_.
6. **K9 "Worker skills are the planner's defaults for re-running a finding."** No such thing
   exists. A verification started by the operator uses the skills the finding intent had. Say that.
7. **K11 uses the existing _Proposed_ status** that A9 already uses for in-scope intents waiting for
   approval (_New intents need my approval_). Two things share one status and one dashed ring, and
   the only difference is a second-line phrase. Make the side-quest unmistakable on the row (its own
   chip, e.g. _Side-quest_), and settle the closing word. **(operator)**

### Should change

8. **K4 "Reopen adds the next worker."** A _Reopen_ action on a not-confirmed finding intent is not
   in any decision. **(operator)** If it is not wanted, drop the phrase; the worker count on the row
   already says how strong the "no" is.
9. **K9 "the planner can also make one."** Whether the planner may start verifications in v1 is
   undecided **(operator)**.
10. **K1b header trigger** — listing open planner questions there too (the board's own proposal):
    yes. They are the same kind of "nothing else will move this" item.
11. **K12** is drawn only for goal settings. The same picker and warning are needed in A8's new-goal
    dialog; it is the first place a link is chosen.

### Leave as designed

Kind as a word chip on the second line with exploration unmarked; the link at the end of that line;
_Not confirmed_ (∅) kept apart from _Negative_ (−); the worker count on a not-confirmed row;
_Waiting for you_ pinned on top with one count on the tab and in the header; _From other goals ·
read-only_ as its own section; the triage-pending card and its four causes; dismissed records under
the attempt in the handoff-summary box; the approve hint; declined proposals kept dimmed with the
reason; the permanent-link lock and the confirm step; the 768 px rows.

---

## Not on any board yet

- The new-goal dialog's reads-from picker (A8).
- Triager and report-reviewer rows in goal settings and Goal defaults (A10 / A9 Settings).
- The two post-compaction settings in goal settings (_Re-send state after a compaction_; _Hand off
  after … compactions_), and injection on/off plus the compaction count on the attempt (A12).
- New tool rows in the worker transcript (A12): a triage dismissal and the retry, the report
  submission and the wait for its verdict, the result at the end of an attempt.
- The Skills tab (`skills-tab-brief.md`).
- A11's states for a fact being checked.

## Operator decisions these boards raise

1. Does a stale report count as "needs you" before a regenerate action exists? Recommended: no.
2. Does the report reviewer edit the report, or only return it? Recommended: only return; the
   worker is the single author.
3. Does a verification write proof files? Recommended: no in v1; it cites its requests.
4. Proofs in one folder per finding? Recommended: yes — bit copies them there when the report is
   accepted, so the finding does not depend on an attempt folder.
5. A dismissed positive: listed among observations with a _Dismissed_ chip, or only under its
   attempt? Recommended: only under its attempt.
6. Side-quest proposals and in-scope approvals share _Proposed_: one closing word or two?
   Recommended: one, _Declined_, for both.
7. _Reopen_ on a not-confirmed finding intent? Recommended: yes, as an operator action that adds
   the next worker — it is the cheap answer to "one worker's no is a weak no".
8. May the planner start verification intents in v1? Recommended: no; operator only.

## Operator answers (2026-11-30)

1. Stale report counts as "needs you": **no**. 2. Reviewer: **returns only**, never edits (read-only).
2. Verification writes proof files: **no**. 4. One proofs folder per finding: **yes**.
3. Dismissed positive: **only under its attempt**. 6. One closing word: **Declined** for both.
4. _Reopen_ on a not-confirmed finding intent: **no** — drop it from K4.
5. Planner-started verifications: **no**, operator only — drop "the planner can also make one" from K9.

---

# Round 2 (2026-11-30, canvas version 1796037742)

New boards: A15 Settings (triage, review, compaction), A12 W1–W10, A8 G4–G6, A9b K3c, A11 F8–F9.
Fixed since round 1: A11 propagation copy and fact-check states; A14 reviewer only returns, no request
counter, the real reason list, no "captures new proofs"; A9b review failed (K3c), third-dismissal
wording, K8 copy, K9 operator-only, one closing word _Declined_; A8 reads-from picker.

## Still to change

1. **A13 L3/L4** — a stale report still counts as "needs you" (4 need you, sorts first). Decided: it
   is shown but not counted, not sorted first, not in the rail count. L3 should read _3 need you_.
2. **A14 P1/P7** — proofs are drawn in the attempt folder (`attempts/att-0412/proofs/`). Decided: on
   acceptance bit copies them to one folder per finding, `findings/<finding-id>/proofs/`. P7's
   missing-folder note names that path.
3. **A9b K4** — _Reopen_ is still drawn on the not-confirmed finding intent. Decided: no Reopen; drop
   the button and "Reopen adds the next worker".
4. **A9b K5** — the dismissed positive (obs-209) is now _Dismissed_, but it is still in the
   Observations list. Decided: dismissed positives appear **only under their attempt** (K7's
   records), not in the list.
5. **A15 S1/S2 defaults** —
   - Triager and report-reviewer default model: the highest **Haiku** available, else the highest
     **GLM Flash**, else the first model of the first harness instance. Not gemini-3-pro / opus-5.
   - _Hand off after N compactions_: default **5** (minimum 1 is fine). A12 W10's "hands off after
     3" follows.
   - _Re-send state after a compaction_ re-sends: the intent's exact question and a finding intent's
     markers, how to end and the result its kind expects, and a wind-down in progress. **Not the
     facts** — they live in the system prompt, which a compaction does not touch.
6. **A12 W7** — the report flow is one call plus a wait: `submit_report` returns a receipt at once,
   then the worker calls **`await_report_verdict`**, which returns the verdict (or _still reviewing_
   after about two minutes, and the worker calls it again). If the worker is busy when a verdict
   lands, bit sends a one-line **notice** ("the verdict for report R is ready"), never the verdict
   itself. Draw the await call as its own row, and the notice; tool names `submit_report` and
   `await_report_verdict` (drop `record_markers`).

## Accepted from the new boards

A15's built-in `triager.md` / `report-reviewer.md` definitions seeded like the others, and the two
roles in Agents' role list; the A15 same-model warning (S3); A12's waiting chips, the n-of-3
dismissal rows, the compaction marker and count; A8's goal picker and confirm step.

## Still not on any board

- The **Skills tab** in target settings (`skills-tab-brief.md`).
- Triager and reviewer sessions in **Agent sessions (A7)** — only if wanted.

---

# Round 3 (2026-11-30, canvas version 1796041490) — final check

All six round-2 changes are on the boards: A13 counts _3 need you_ (stale report not counted); A14
proofs under `findings/F-6/proofs/`; A9b K4 has no Reopen (the only "reopens" left is the triage
card's Dismiss, which is correct) and obs-209 is gone from the Observations list; A15 defaults to the
highest Haiku, hand-off 5, and re-sends no facts; A12 W7 shows `submit_report`, `await_report_verdict`
and the one-line notice, with "of 5". A7 now draws triager and report-reviewer sessions.

## One answer the boards still ask for

- **A7: check sessions in the default Agent sessions view?** They are short and many (one per
  positive and per report). Recommended: leave them out of the default view; the filter shows them.

## Not yet updated

- **A16 Skills** is unchanged since `skills-tab-review.md`. Its cuts (fixed folder, no file-missing
  or gone rows, no exposed-to column or list, no search, no ··· menu, preview = the file, no settings
  menu at 768 px, edited text reaches the next open) still need to go onto the board.

## Operator answer (2026-11-30, after round 3)

- **A7:** check sessions (triager, report reviewer) are listed in the default Agent sessions view,
  with a filter that hides them, on by default.
- **A7 brief sent (2026-11-30):** a _Hide checks_ toggle beside _Needs you_, on by default; quiet line naming hidden check sessions; choosing Triager/Report reviewer in the agent filter overrides it. E9's "Proposed — confirm" items (names, Checks heading, opens on the attempt's surface, own page with back link) accepted by the operator.
