# Skills tab — design brief

A design brief, not a spec. A new tab in **Target settings**, built on the existing **Agents** tab
(A10). Reuse that tab's layout and states wherever this brief does not say otherwise. 2026-11-30.

---

## 1. What a skill is

A **skill** is a written procedure an agent can load when it needs it: one testable procedure per
skill ("web-cache deception via path confusion"), not a family ("cache bugs"). Each skill is a
folder with a `SKILL.md` file whose header gives a name, a one-line description and the role it is
for.

Properties that drive the design:

1. **Two roles only.** A skill is for the **planner** or for a **worker**. It lives in
   `skills/planner/` or `skills/worker/`, and its header says the same (`agent_role`).
2. **Skills are files bit scans**, exactly as agent files are: on launch and on Refresh. Nothing is
   edited in the page.
3. **Workers do not get every worker skill.** The planner sees an index of worker skills (name and
   description) and chooses, per intent, which ones that intent's workers get. Planner skills all
   go to the planner.
4. **A skill can be present but not offered**, with a reason: the folder and the header disagree
   about the role, the header is missing a name or description, or the file cannot be read.

## 2. Where it goes

Target settings gains a **Skills** tab beside Agents. Same header row (folder path, last scan time,
**Refresh**).

## 3. What the operator does here

1. **See which skills exist**, grouped **Planner** and **Worker**. Expect 5–40 worker skills and a
   handful of planner skills.
2. **Read what an agent is told about a skill**: its name and one-line description are all the
   planner sees when choosing, so they must be visible on the row without opening anything.
3. **Open a skill** to read its full text (read-only preview, as the Agents tab previews a prompt).
4. **See why a skill is not offered**, in the row, in words — and how to fix it (the fix is always
   in the file).
5. **Refresh** after editing files on disk, and see what changed: new, changed, gone.
6. Optional, propose whether it earns its place: **which open intents currently expose a worker
   skill** (a count on the row, a list in the preview).

## 4. Differences from the Agents tab

- No model or harness pill, no "Runs as", no fallback choice, no Delete: a skill is not run on its
  own and is removed by deleting its folder.
- No goal-defaults section.
- Two fixed groups instead of one group per role.
- The preview shows one text (the skill), not the three-part prompt preview.

## 5. States to cover

- **Empty**: no skills folder, or an empty one. Say where the folders go and what a skill file
  needs; show the minimal header.
- **Steady state**: both groups populated.
- **Not offered**, one row per reason (role mismatch, missing name, missing description,
  unreadable).
- **File missing**: a skill an open intent still names, whose folder is gone. The intent's workers
  run without it; say so.
- **After a Refresh** that found one new and one changed skill.
- **A long worker list** (40 rows): is a search or filter needed?
- The preview of a long skill.

## 6. Deliberately out of scope

- Editing or creating skills in the page.
- Choosing skills for an intent here. The planner does that; the goal page shows the result.
- Per-goal or per-agent skill sets.
- Usage statistics.

## 7. Copy that has to be right

- The page should teach the "one procedure per skill" rule where a new operator will see it — the
  empty state and a line under the Worker group heading. Suggested: _"One testable procedure per
  skill. The planner picks which of these each intent's workers get, from the name and description
  alone."_
- Not offered, role mismatch: _"In `skills/worker/` but its header says `agent_role: planner`. Move
  the folder or change the header."_
- File missing: _"Named by 2 open intents. Their workers run without it."_

## 8. Constraints

- Tablet width and up (`AGENTS.md`); show a not-offered row at 768 px.
- Reuse the Agents tab's rows, reason text style, Refresh behaviour and preview pane.

## 9. Questions worth raising back

- Is the description shown in full on the row, or truncated with the full text in the preview? The
  planner chooses from it, so truncation hides what matters.
- Does the "exposed by N intents" count belong here or only on the goal page?
