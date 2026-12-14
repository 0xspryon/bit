# Findings list — design brief

A design brief, not a spec. Decide the surface; the data model below is settled. Companion briefs:
`finding-page-brief.md` (one finding) and `goal-page-intent-kinds-brief.md` (where findings come
from). 2026-11-30.

---

## 1. What a finding is

A **finding** is a confirmed claim about the target: something a worker demonstrated against
markers declared up front, that a triager agent checked against the cited requests, and whose
report a reviewer agent accepted. It is the unit the operator eventually reports.

Properties that drive the design:

1. **Findings belong to the target, not to one goal.** Every goal's planner sees every finding. A
   finding remembers the goal and the finding intent it came from.
2. **A finding is versioned.** Each change (the planner qualifies it, a verification runs, the
   operator withdraws it) is a new revision. The list shows the current one.
3. **A finding has a report**, written from one revision. If the finding has moved on since, the
   report is **stale** — not wrong, just behind.
4. **A finding can be re-verified** later. Its latest verification state is one of: never verified,
   being verified, reproduced, not reproduced, inconclusive.
5. **Duplicates are allowed.** Two findings can describe the same bug; the operator withdraws one.
   Nothing detects or merges them.

## 2. Where it goes

The rail already has a **Findings** item (`/t/<id>/findings`) with no page behind it. This is that
page. Propose whether the rail shows a count, and of what (findings needing attention is the
candidate — see §3).

## 3. What the operator does here

1. **Scan what has been found** on this target: 0–30 findings, typically under ten.
2. **See what needs them.** Three things do, and they should be findable without opening each row:
   - the reviewer flagged the report _needs your attention_;
   - the report is stale;
   - the last verification came back _not reproduced_ or _inconclusive_.
3. **Open a finding** (the finding page).
4. **Tell withdrawn findings from live ones.** Withdrawn findings stay on the page — agents still
   see them, so the operator must too — but out of the way.

Each row needs: an id (F-12), the claim in one line, state (confirmed / withdrawn), latest
verification state with its date, report state (current / stale / needs your attention), the goal
and finding intent it came from, and when it was confirmed.

No actions on the row beyond opening it. Withdraw and Verify live on the finding page.

## 4. States to cover

- **Empty.** No findings yet. Say what produces one (a finding intent that came back positive) and
  link to Goals; do not show a bare "no findings".
- **A handful, all quiet.**
- **Mixed**: one needing attention, one stale report, one being verified, one not reproduced, one
  withdrawn, and two that look like duplicates.
- **Findings from several goals**, including a goal that has ended.

## 5. Deliberately out of scope

- Severity scoring, CVSS, bounty amounts, submission status to a program.
- Duplicate detection or merging.
- Bulk actions.
- Creating a finding by hand. Findings come only from finding intents.
- Filters beyond what ten to thirty rows need; a search box is fine if the shell already has one.

## 6. Copy that has to be right

- **Stale** must not read as "invalid". Suggested: _"Report is behind the finding (written from
  revision 2, finding is at 4)."_
- **Not reproduced** must not read as "fixed". A failed reproduction can mean a changed test
  condition. Suggested: _"Not reproduced on 30 Nov"_ — never "Fixed".
- **Withdrawn** shows the operator's reason on hover or in the row's second line.

## 7. Constraints

- Tablet width and up (`AGENTS.md`). Show the densest row at 768 px.
- Reuse the shell and the list pattern of the Goals and Facts pages.

## 8. Questions worth raising back

- Group by goal, or one flat list sorted by "needs attention, then newest"?
- Are withdrawn findings a collapsed section or dimmed rows in place?
