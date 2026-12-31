# Changelog

Each release of bit, newest first. `bun run release` writes it.

## 0.0.10 (2026-12-31)

Since bit-v0.0.9:

- Merge fallbackno (a fallback worker's genuine No settles the intent as Negative, also over an earlier worker's Inconclusive; a positive nobody could check still keeps it Inconclusive) onto develop (1d228b35)
- Merge workerfb1 (a fallback worker, last in every intent's chain, that runs only when no worker before it gave a real answer; a worker evaluator that finds which workers' models refused, whose No then counts for nothing; 0072) onto develop (74b6bf34)
- Design: a fallback worker, the last of an intent's chain, run only when no worker before it gave a real answer (fc25447b)
- Merge liveworker (a change of the goal's default worker reaches every worker that has not started, on intents already planned too; the save message says so) onto develop (8f04ba74)

## 0.0.9 (2026-12-28)

Since bit-v0.0.8:

- Merge yolo1 (YOLO mode: a goal that runs without waiting for its operator; its main agent, butler and bit decide what waited, and each decision is listed with what overrules it; 0071) onto develop (41874deb)
- Merge savepause1 (the goal agent saves facts and constraints on the operator's word; a goal's planner can pause it, and every later round knows; the Planner tab as designed in A25 and A26; 0069, 0070) onto develop (b91ea885)
- docs: YOLO design: a vaguer question in place of the one asked is a refusal too (730c12a7)
- Merge fallback1 (a fallback main agent of another model family after a refusal; a small evaluator reads each main agent's run; rounds stopped by a safety filter say so; 0067, 0068) onto develop (28c9a825)
- docs: YOLO design: bit's message is added to a Claude Code transcript, never to Pi's (19e18579)
- docs: YOLO design: the evaluator's transcript starts with what bit sent the main agent (a7248cb3)
- docs: YOLO design: the evaluator reads the whole transcript; the fallback gets all the main agent had (17cbe5ed)
- docs: YOLO design: the evaluator knows what the main agent knew (1352ac2a)
- docs: YOLO design: the evaluator reads the fallback's run too (c200c1e7)
- docs: YOLO design: a small evaluator finds refusals; the fallback runs only after one (602c2703)
- Merge access1 (full_access takes read_only's place, 0066: what is reached through an in-scope host counts as in scope; an excluded host stays out; running workers get the block's new end) onto develop (a8f5e550)
- docs: YOLO design: the fallback main agent checks every main-agent run (796a2399)
- docs: YOLO design: how a safety stop looks through Pi, measured (f8271349)
- Merge docs/yolo-mode (approved design: access options, fallback main agent, YOLO mode) onto develop (d5e7da7c)

## 0.0.8 (2026-12-26)

Since bit-v0.0.7:

- docs: v2 roadmap takes over the usage-limit wait and Discord notifications from the deleted sprint roadmap (c31024a8)
- docs: remove the outdated sprint-roadmap.html; format:check now passes with no exception (e54fea0a)
- Merge workername (a worker's MCP server is bit-worker in every attempt, so the next worker reads its tools from the prompt cache: 33,752 of about 49,400 tokens on the first call; older transcripts still read) onto develop (cd3c63bf)

## 0.0.7 (2026-12-26)

Since bit-v0.0.6:

- docs: an MCP registration's name is not unique per attempt any more: planner stages share one per kind, kept apart by session (5d5e91fc)
- Merge idlechats (a planner stage's MCP server has a fixed name, so rounds share the prompt cache; a goal chat nobody uses for GOAL_CHAT_IDLE_MS, one hour, is closed and the next message reopens it; review 1 Fail with two M, all six findings fixed) onto develop (ee034600)
- Merge publicpages (a service or files reached through a host limit only what a bug opens up: what the host serves in normal use stays open to tests, unless excluded; 8 of 8 live cases) onto develop (6b6d448b)
- Merge contexts4 (execution contexts, step 4: what agents may do with a service or files reached through an in-scope host, for the target or one service: read only, report only or excluded; review 1 Pass, both findings fixed) onto develop (9604f78f)
- Merge contexts3 (execution contexts, step 3: what was reached through a host stands in the Surface graph with its panel and Withdraw, on an observation's page and in the report brief; review 1 Fail with one M, all five findings fixed) onto develop (a9bede6f)
- Merge contexts2 (execution contexts, step 2: workers record what they reached through an in-scope asset, agents read it, and the report_only rule stands in every scope block; review 1 Fail with one M, all five findings fixed) onto develop (2633a7e5)
- Merge contexts1 (execution contexts, step 1: services and files behind an in-scope host in the store, migration 0064; a path traversal is no longer recorded as an asset; review 1 Pass, its two Lows fixed) onto develop (08a4379e)
- Merge docs/execution-contexts (the approved design for services and files reached through an in-scope asset) onto develop (03924f64)

## 0.0.6 (2026-12-25)

Since bit-v0.0.5:

- Merge needsyou (the Needs you page: everything on a target that waits for the operator, with its buttons, and its number in the rail, the lists of targets and the tab title; the review's findings fixed) onto develop (c2749ecd)
- Merge intentgroups and plannerdrop (the Intents tab in four groups with what needs the operator first and its buttons on the row, one count of it for tabs, Goals list and goal picker; the planner's rounds in a dropdown with their own address; both reviews' findings fixed) onto develop (5e2ea16b)
- Merge chatquestion (Chat opens on a planner question when the goal has no chat yet; a page reloaded while Answer opens the chat no longer cuts it) onto develop (0a9cbc01)

## 0.0.5 (2026-12-25)

Since bit-v0.0.4:

- Merge intentorder (the planner sets the order its goal's waiting intents start in and may withdraw one; the target's slots still go round its goals; review 1's four findings fixed) onto develop (8a180267)
- Merge runlimit (a refused Run is said above the dialog's buttons and leads to the target's limit; a goal's Run at most says when that limit holds it back) onto develop (990fb879)
- fix: messages in a worker's chat sit at the right edge, as in the other chats (72ed4755)
- Merge stagewidth (a wide line no longer pushes the planner's transcript off the page; its opening line sits between its two rules) onto develop (30c6d775)
- build: move the Bun pin from 1.4.3 to 1.5.0 (08253fd7)

## 0.0.4 (2026-12-24)

Since bit-v0.0.3:

- Merge intentpage (an intent on its own page; browser Back finds it as it was left; a tablet's Intents table shows the question; review 1's six findings fixed) onto develop (1f4e3bff)
- Merge obspage (an observation on its own page; the crumbs are the way back, the section crumb split) onto develop (3c9ea03e)
- Merge graphids (a valid positive is always stored; the butler merges ids; the graph counts positives) onto develop (fb18cd79)
- Merge findpage (the Finding page as designed; the rail counts live findings) onto develop (8a401363)
- Merge constraint-order (constraints saved in one millisecond keep their order; two flaky tests) onto develop (2efb94f5)
- Merge checkurl (a triager's or report reviewer's session has its own address) onto develop (f77c20f6)

## 0.0.3 (2026-12-24)

Since bit-v0.0.2:

- Merge display (the graph says when only its assets, or a live re-read, failed; 768 px header, Goals date and Scope fixes; review 1 Pass, its four Lows fixed) onto develop (f1caf5ec)
- Merge slowtests (the seven slowest test files 328 -> 207 s; a scope's two watchers can no longer stop each other before the agent's jobs are killed; review 1 Pass) onto develop cc85f103 (0eeba918)
- Merge estate (UAT items 1, 6: Assets' Estate tab folds into the Surface graph with scope chips, filters and Exclude / Include; the page is now Scope; asset counts follow the record; review 2 Pass, its two Lows fixed) onto develop cac51bb7 (cc85f103)
- Merge goaldef (UAT items 5, 7: a goal carries how it ends; the planner closes met, ruled out or out of ideas on a checked basis; the goal agent edits the goal on the operator's yes; checking roles on Claude Code may use the operator's read-only MCP tools; migration 0062; review 2 Pass, its two Lows fixed) onto develop e395a213 (cac51bb7)
- Merge test-parallel (the server suite on three workers, the full suite under 1.5 GB; operator 2026-12-23) onto develop 9feaa196 (e395a213)
- Merge dismissed-line (a dismissed planner question stays in the planner's briefing, not to be asked again; uata review 1, R1-L1) onto develop f3ff0316 (9feaa196)
- Merge uata (UAT items 2, 4, 10: the goal agent reads the scope; a plain chat message answers a planner question, and Dismiss; a new goal session opens on the harness, model and thinking picked in its pill; review 1 Pass, one Low open for the operator) onto develop a2608163 (f3ff0316)

## 0.0.2 (2026-12-23)

Since bit-v0.0.1:

- Merge ptree-guide (round ptree: workers place each observation on the surface tree — a required node on record_observation, the placement receipt, move_observation, migration 0061; the placement guide on a session's first record_observation, re-armed on compaction; review 1 Pass with its two test gaps closed) onto develop fd80bb18 (a2b59f7e)
- Merge sdk-bump (Claude Agent SDK 0.3.356) onto develop (fd80bb18)
- Merge obev-fix (obev review 1: Event log rows keep their goal under a Kind filter, fold below a 1000 px list, the label test sees any prefix, the triage card says being checked while a run is open) onto develop 87607054 (9a7e5c67)
- Merge obev (the Observations page and the Event log: target-wide observation and event reads with server-side filters and paging, the five triage states, live refresh and an N-new-events pill; Evidence and Workers leave the rail) onto develop 6143646a (87607054)
- fix(web): the Assets scope lists, Add bar and importer strip run the column's full width (6143646a)
- docs(release): install a release with an absolute path; bun add -g refuses a relative one (3d61287a)

## 0.0.1 (2026-12-21)

Since bit-v0.0.0:

- feat(release): cut release/<version> from develop with the version in package.json and a CHANGELOG.md section, then push that branch (c70ffbb9)
