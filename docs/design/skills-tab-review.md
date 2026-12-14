# A16 Skills — design review (simplicity pass)

Reviewed against `skills-tab-brief.md` and the operator's instruction: **simplicity, for both code and
design**. 2026-11-30.

**Verdict:** the board is clear, well written, and follows the Agents tab as asked. It is also bigger
than the job. A skill is a text file with a name and a description; the page has one job — show which
skills exist, which bit cannot offer and why, and let the operator read one. Everything below is a
cut. Each one removes a state from the design and a code path from the build.

## Cut

1. **The skills folder is not a setting.** It is always `skills/` inside the agent definitions folder,
   with `planner/` and `worker/` inside, and bit creates the two subfolders when they are missing. No
   path field on this tab, and no "No folder at that path" state (SK1). The folder card keeps only the
   read-only path, Refresh and the status line.
2. **No "file missing" row (SK3).** A skill whose folder is gone simply leaves the list; the status
   line says _1 gone_. An intent that named it gives its workers the skills that still exist. Nothing
   to track per intent, no warning row, no "leaves once no intent names it" rule.
3. **No one-scan "gone" row (SK4).** Same reason: the status line counts it, the row is not drawn.
4. **"new" / "changed" marks only if the Agents tab's component is reused unchanged.** If they need
   any new code, drop them and keep the counts in the status line.
5. **No "Exposed to N open intents" column, and no "Exposed to" list in the preview.** It needs a
   query across every open intent of every goal, kept current. The goal page already shows each
   intent's skills. Drop _Not in use_ with it. Planner rows lose their _Every round_ column too: it is
   the same for every row.
6. **No search (SK5, SK5b).** Forty rows sorted by name are found with the browser's own find. Add
   search later if the list outgrows that.
7. **No ··· menu.** The row opens the preview; _Copy path_ lives in the preview.
8. **The preview is the file.** Back link, name, role, path with _Copy path_, then `SKILL.md`
   verbatim in one mono block, scrolling. Drop the header-as-fields block, _What the planner sees_
   (the row already shows exactly that), the length, and _Exposed to_.
9. **SK7: do not fold the settings nav into a menu here.** That is a change to every settings tab and
   belongs to a settings-wide frame, not to this one. At 768 px the Skills tab uses whatever Settings
   does today; rows drop the folder line under the description, as drawn.

## Change

10. **SK4 "a worker already running keeps what it started with" is not true and must not be drawn.**
    Harnesses read a skill's body when the agent opens it, not at session start, so a worker that
    opens a skill after an edit reads the new text. Copy: _"Edited skills reach agents the next time
    they open them."_ (Keeping a snapshot per session would mean a copy of every skill per session;
    not worth it.)
11. **Not-offered reasons: three, not four, if `agent_role` goes** (operator decision below). The
    folder already says the role; the header field only adds a way to disagree with it. Without it
    the reasons are: missing name, missing description, unreadable — plus _name differs from folder_,
    which the Agent Skills rule requires.

## Keep

The empty state that teaches (SK1) with the minimal example and _Copy example_; two fixed groups,
Planner then Worker, with counts; name in mono and the **full description** on the row (the planner
chooses from exactly that); not-offered rows dimmed in place with the reason and the fix; Refresh and
the status line; the 768 px row.

## Operator decision

- **Drop `agent_role` from the header?** The folder (`planner/` or `worker/`) decides the role.
  Recommended: yes — one source of truth, one fewer field to write, one fewer refusal. This reverses
  the earlier "with an `agent_role` field" decision, so it is yours to make.

## Resulting page, in one paragraph

Target settings › Skills: a folder card (path, Refresh, _Loaded … · since the last scan: 1 new, 1
gone, 2 not offered_), then _Planner (4)_ and _Worker (12)_, one row each — name, full description,
and for a skill bit can't offer, a _not offered_ chip with the reason and the fix. A row opens the
file, read-only. Empty folder: the teaching panel.

## Operator answers (2026-11-30)

- **Keep `agent_role`.** The role-mismatch reason stays (four not-offered reasons, as SK3 draws them).
- Cuts 1–10 stand.

# Round 2 (2026-11-30, canvas version 1796074509) — board update check

Checked against `skills-tab-board-update.md`, text and render (1280 and 768 frames, dark).
**Pass.** Every cut and change landed: read-only folder card with Refresh and one status line, no
path field or missing-folder state; Planner then Worker with the one-procedure line; full
descriptions; folder column; four not-offered rows with bit's own sentences (duplicate sentence as on
`findings-f2`); no exposed-to, Every round, search, ··· menu, file-missing or gone rows; the
new/changed marks reuse A10's; the preview is the file verbatim with Copy path; _"Edited skills
reach agents after the next scan, the next time they open them."_; 768 px moves the folder line under
the description and keeps the settings nav; the empty state's example quotes its description.

Nit (optional): SK3/SK4 say `skills/worker/twin is that skill`, but no offered `twin` row is drawn.
Add it so the duplicate sentence points at something visible (Worker 17 in SK3).
