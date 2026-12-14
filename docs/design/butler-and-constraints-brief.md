# The butler and constraints — design brief

A design brief, not a spec. 2026-12-03. Five things built in the surface-tree slices ST2–ST3b need a
designer's look; one (§6) is still to be built and needs its design first. Everything in §1–§5 exists
and works: what is asked is a review — keep, change, or redesign — with the states named here.

Screens to look at: the running app, or the screenshots in `bit_evidence/surface-st3b2/shots/`
(Constraints view, 768 and 1280 px, light and dark), `bit_evidence/surface-st3b1-fix1/shots/` (round
list) and `bit_evidence/surface-st2-review2/shots/` (intent rows). The Constraints view was built from
the accepted mockup `bit-plans/surface-tree/constraints-view-mockup.html`. Tablet (768 px) upward
only; phones are out of scope.

---

## 1. What the butler is

Each planner round now starts with a **butler**: a housekeeping agent that runs before the creative
planner stages. It steers or stops workers that drift, acts on the operator's housekeeping notes ("stop
the worker mapping users"), judges the constraints workers propose, and checks that running workers keep
to the approved constraints. It writes nothing the later stages read except through the record. When
there is nothing for it to do (no worker running, no note, nothing to judge) it does not run at all.

## 2. The butler in goal settings and goal defaults

A **Butler** row leads the Planner section on both pages: an agent-definition picker and a model pill.

- The pill has a state no other row has: **inherited** — it shows the main agent's model with "Same as
  the main agent" until the operator picks one of its own; then a text button "Use the main agent's"
  clears it. Today it reuses the plain row and pill styles; the inherited state has no look of its own.
- Known, not new: the goal-defaults page overflows by 49 px at 768 px (every control column, not only
  this row).

## 3. The butler in a round's stage list (Planner tab)

- A **Butler** step comes before the chain's steps. Its states: ran (done), **nothing to do** (it did
  not run: neither done nor failed), failed or was stopped (the round carried on without it), running.
  Today "nothing to do" uses the skipped style with the words "skipped · nothing to do".
- Its second tab is **Inbox** where other stages have **Briefing**.
- The round list's wording grew: "butler + 5 stages", "butler + main agent", "· 1 skipped". It now fits
  768–1440 px; check it reads well.
- When the butler did not finish, the main agent's notes wait for the next round, and the stage says so
  in one sentence. Is that enough for the operator to see why a note is still open?

## 4. The Constraints view (review as built)

A rail item **Constraints** with a waiting count; tabs **Waiting for you** / **Approved**; approved rules
grouped by tree node in tree order, "Whole target" first; each rule with its kind (Policy / Behavioural),
why, provenance and "blocked N intents"; ⋯ Edit / Move to another node… / Retire… / Delete…; waiting cards
with the butler's reason and Approve / Edit and approve / Reject… (reason required); a duplicate shown
side by side; a composer with a node field, kind hint, rule and optional why; Retire and Delete dialogs.

The implementer's open points:

1. The provenance line prints a raw model id ("worker claude-haiku-4-5") when the model has no label.
2. Retire and Delete dialogs print each blocked intent's whole question; long ones make the dialog tall.
   Cut, clamp, or expandable?
3. After the last waiting rule is approved the page stays on the empty *Waiting for you* tab.
4. *Waiting for you 0* is shown when nothing waits — show the tab at all?
5. The "N more are with their goal's butler" aside on the Approved tab: place and wording.
6. The duplicate card's side-by-side layout stacks at 768 px.
7. The node field's choice list (whole target first, then up to eight matching paths) and its empty
   state.
8. On the attempt page, the end panel's "Blocked by "…" · Constraints" line.

Also from ST3b-2's review (N2): an *Edit and approve* in progress disappears without a word when another
tab approves the same rule first (the card goes in about a second; the typed words are lost). What should
the operator see?

Also: the provenance line on an agent-proposed rule is long (worker, goal, intent, attempt, observation,
who approved, when) and wraps at 1280 px; what must stay on it?

## 5. Intent rows at 768 px (from ST2)

With the rail open at 768 px, intent rows are 89–105 px high (58 px elsewhere): a host breaks mid-port
(`127.0.0.1:496` / `0`), and a path longer than three lines loses its `+N`. With the rail collapsed 768 px
behaves like 1024 px. Choose: trim the Status and Attempts columns, a rail that starts collapsed below
about 1024 px, or something else. The intent's node span is also never visible at 768 px in the
one-line meta.

## 6. To design before it is built: Stop butler

The operator decided (2026-12-03) that a hung butler gets a **stop of its own**, not a time limit:
*Stop butler* ends the butler's stage only; the round carries on to its creative stages as a round whose
butler did not finish. *Stop round* stays as it is. ST3c builds it on the running Butler step with a one-line confirmation, as a placeholder. Where does *Stop butler* live — on the running
Butler step, beside *Stop round*, or both — and how does a confirmation (if any) say that the round goes
on?

## 7. Next, for ST4: the node picker

ST4 hangs operator facts on tree nodes (as constraints are), marks a fact **contradicted** when a fact
check disagrees, and lets a goal read another goal's observations (goal links). The constraints
composer's node field is the first node picker; ST4 needs the same picker on the Facts page. Review the
node field with that second use in mind, and sketch the contradicted mark and the goal-link control if
time allows.

### 7a. As ST4 built it (2026-12-04)

ST4 is built; review these as they are (screenshots in `bit_evidence/surface-st4/shots/`):

1. **The contradicted mark** on a fact: an agent's reason can run four lines and is shown whole. *Keep as is*
   sits at the right at 1280 px and wraps under the hint at 768 px.
2. **Node headings** on the Facts page: the mono path plus "· and everything under it"; "Whole target" in the
   same style.
3. **The move dialog** (the node field with nearest-path buttons).
4. **Reads from** in a goal's Settings, above Butler, with its explanatory paragraph; the picker runs the card's
   full width at 1280 px; "No other goal on this target" when there is none; "Read by:" lists titles as links.
5. **Older, not ST4:** the Facts page's "Approved 2" heading renders oversized inside a bordered strip.
6. **Open:** should a goal's Observations page also show what it reads through its links (today only agents
   see them)?
