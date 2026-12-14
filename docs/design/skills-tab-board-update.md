# A16 Skills — board update (for the designer)

Please update A16 to the simplified page agreed after review. The look stays the Agents tab's.
Most of this is removal: each cut takes away a state and a code path. bit's side is already built,
so the copy below is what bit really says.

## The page

**Target settings › Skills.** One job: show which skills exist, which ones bit can't offer and why,
and let the operator read one. Skills are edited as files, never on this page.

1. **Folder card.** The path is read-only: always `<agent definitions folder>/skills/`, with
   `planner/` and `worker/` inside (bit creates them). There is no path field. The card has
   **Refresh** and one status line:
   _Loaded 14:02 · since the last scan: 1 new, 1 changed, 1 gone, 2 not offered_.
2. **Two groups**, **Planner (4)** then **Worker (12)**. Under the Worker heading, this line:
   _"One testable procedure per skill. The planner picks which of these each intent's workers get,
   from the name and description alone."_
3. **Each row** shows the name in mono, the **full description** (never cut short, because the
   planner chooses from it) and the folder in a muted line. Clicking a row opens the preview.
   - _new_ / _changed_ marks: only if they are exactly the Agents tab's marks. Otherwise drop
     them; the status line already counts them.
4. **Not offered.** The row stays in place, dimmed, with a _not offered_ chip and bit's sentence,
   which also says how to fix it. Draw these four:
   - _agent_role is planner, but the skill is in skills/worker/: move its folder to skills/planner/
     or change agent_role_
   - _no description: front matter needs name, description and agent_role_
   - _name 'another-name' differs from its folder 'folder-differs': a skill's folder is named
     after it_
   - _duplicate name 'twin': skills/worker/twin is that skill. Give this one its folder's name,
     'twin-copy', or remove it._

   For reference, bit's other reasons use the same style: no SKILL.md, file unreadable or too
   large, front matter missing or not valid YAML, invalid name, missing agent_role, a name used by
   one of bit's own skills, an empty body.

5. **Preview** (read-only): back link, name, role, path with _Copy path_, then `SKILL.md`
   verbatim in one scrolling mono block. Draw one long skill.
6. **Empty state** (keep the current teaching panel): where the folders go, the one-procedure rule,
   and a minimal example with _Copy example_. Quote the description in the example, because an
   unquoted colon breaks the YAML:
   ```
   ---
   name: web-cache-deception
   description: "Use when a cache keys on the path: test whether a static-looking suffix caches a private page."
   agent_role: worker
   ---
   ```
7. **At 768 px** the rows move the folder line under the description. The settings navigation
   stays as Settings has it today; no menu on this tab.

## Remove from the board

- The path field and the _No folder at that path_ state (SK1).
- The _file missing_ row (SK3) and the _gone_ row (SK4). A skill whose folder is gone leaves the
  list; the status line counts it.
- The _Exposed to N open intents_ column, _Not in use_, and the _Exposed to_ list in the preview.
  The goal page already shows each intent's skills.
- The _Every round_ column on planner rows, since it is the same for every row.
- Search (SK5, SK5b). With up to 40 rows, the browser's own find is enough.
- The ··· menu. _Copy path_ moves into the preview.
- From the preview: the header shown as fields, _What the planner sees_, and the length.
- The folded settings menu at 768 px (SK7).

## Change

- SK4's _"a worker already running keeps what it started with"_ is wrong. Replace it with:
  _"Edited skills reach agents after the next scan, the next time they open them."_

## Frames wanted

- empty;
- steady (both groups);
- not offered (the four rows above);
- after a Refresh (status line with counts, plus marks if kept);
- preview of a long skill;
- a not-offered row at 768 px.
