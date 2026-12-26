# v2 roadmap

Ideas accepted in principle but deliberately **not** designed or built in v1. Each entry records
what was agreed, what is still open, and why it was deferred. Nothing here is a commitment to a
shape — the design work happens when the item is picked up.

Source: the 2026-11-29 brainstorm comparing bit with "I Didn't Build an AI That Finds Bugs. I Built
a Cage."

---

## 1. Account leases — a read/write lock over engagement accounts

**Status:** accepted as a v2 feature. Not designed.

### The problem it solves

Test accounts are a shared, real-world resource. Two workers in different attempts — and in
different goals — can use the same account at the same time, and when one of them changes that
account's state the other's observation becomes meaningless without either worker knowing. Worse,
neither worker currently has any way to learn that other workers exist.

A lease solves three things at once:

1. **Correctness.** A state-changing test gets the account to itself, so its markers mean what the
   worker thinks they mean.
2. **Awareness.** A refused lease is how a worker discovers it is not alone, and it can say so to
   the planner instead of silently colliding.
3. **Pacing.** A lease held over a whole target is the enforceable form of a rate-limit fact: one
   holder means no concurrent traffic.

### The concrete cases (2026-12-01)

Two of the operator's worker skills now depend on exclusivity that bit cannot enforce, which makes
them the test for any lease design:

- `measure-rate-limit-threshold` must be the only worker on a host, or the number it measures is
  meaningless. It says so and refuses to send when it knows otherwise, but a worker that is simply
  wrong about being alone still ramps. Today the only real control is the operator setting the
  goal's **Run at most** to 1; the planner skill `pace-rate-limited-hosts` is advice, not a lock.
  This is the host-level lease (point 3).
- `session-survives-credential-change` changes a shared test account's state — a password change, a
  revoke, a logout — which breaks every other attempt signed in as that account mid-run. This is the
  account-level lease (points 1 and 2).

Either skill is a good acceptance test: with leases, the planner should be unable to schedule a
second worker against the held host or account, and the refused one should learn why.

This is explicitly **not** about secrecy. Engagement credentials are bogus by construction and are
ordinary operator facts, visible to every agent (see `DECISIONS.md` and the facts design).

### What was agreed

- **Two modes, like a database lock.** `shared` for read-only use of an account; `exclusive` for
  anything that changes its state. Many shared holders; one exclusive holder; an exclusive lease
  excludes the shared ones.
- **Held by the attempt.** The lease's lifetime is the attempt's lifetime, so it is released on
  every exit path, including the ugly ones.
- **Scoped to the target, not the goal.** The account is a real resource; a second goal's worker
  collides with the first's just as readily.
- **Build it on the existing claim machinery.** bit already has attempt-scoped workspace/folder
  claims whose withdrawal paths were hardened across slices 5a, 6a and W1: stop, failure,
  `harness_unreachable`, client abort mid-approve, wind-down, server SIGKILL. A second,
  independently written lock would rediscover every one of those leaks.
- **Refuse with information rather than block.** A lease request that cannot be granted should
  return who holds it, on what intent, and since when — not sleep inside a tool call. The worker
  then reports to the planner, or records the typed inconclusive reason
  `needs_second_identity` and stops. A tool call blocked for minutes inside an attempt is a stall
  the operator cannot see.

### Open questions for the v2 design round

- **Maximum hold and breaking.** An exclusive lease held by a hung attempt freezes the round. A
  maximum hold with a supervisor-side break is needed, and the break must be recorded on both the
  breaker and the broken attempt — a worker whose account was taken mid-test must not report its
  observation as if conditions held.
- **Granularity.** Is the lease over an account, an account plus a tenant, or an arbitrary named
  resource? A named-resource lease is more general and would also cover "the whole target" for
  pacing, at the cost of the planner having to name resources consistently.
- **Queueing.** Refuse-only is simplest. A queue is friendlier but needs fairness and a way for the
  planner to see the wait.
- **Who acquires?** The worker at the moment of need, or the supervisor when it starts the attempt
  from the intent's declared resources? Supervisor-side acquisition fails earlier and avoids a
  worker doing half a test before being refused, but it needs the intent to declare what it will
  touch.
- **Interaction with the goal loop's concurrency.** Leases could deadlock a round if two workers
  each hold half of what the other needs. Either keep leases single-resource per attempt, or order
  acquisition.

---

## 2. Knowledge statements and search

**Status:** direction agreed, scope deferred.

v1 stores **operator facts** only: few, operator-approved, pushed into every prompt. A larger
**application knowledge** store — distilled claims about this target with their source quote and
link, written by agents — is a v2 concern, because its approval economics are different: hundreds of
agent-written statements cannot each pass an operator approval dialog.

Agreed when it is built:

- **FTS5 first, not vectors.** Keyword search over a few hundred statements and documents, inside
  the existing SQLite file and driver. No embedding model, no network call per statement, and a
  match you can explain.
- **No LadybugDB.** If vectors are ever justified, the direction is `sqlite-vec` in the existing
  database or libSQL/Turso as a _second_ store for the corpus only. Facts, attempts, observations
  and goals do not move.
- The honest risk that motivated keeping it simple: a silent retrieval miss is indistinguishable
  from "there is nothing recorded about this", and an agent cannot tell those apart.

---

## 3. Conditions as structured data in coverage

**Status:** identified gap, deferred.

`coverage.ts` decides supersession on claim + actors + assets and does not compare test conditions.
Consequences: a closure reads as unconditional, and nothing can mark a closure stale when a
condition it depended on changes.

The fix needs conditions to be comparable data — auth state, identity, tenant, verb, content type —
rather than prose, which is a contract change plus a supersession change. Deferred until the v1
findings loop shows which conditions actually matter in practice.

---

## 4. Automatic recheck triggering

**Status:** deferred; the manual path is v1.

v1 gives a finding a last-confirmed timestamp, a derived "last checked N days ago" line, and an
operator-triggered recheck. The dependency graph — a fact revision or an edited account marking
every positive that depended on it as needing a recheck, and scheduled rechecks — waits for item 3,
since it needs structured conditions to know what depended on what.

See `DECISIONS.md` §16, which already defers generalized dependency propagation and leaves the
retest workflow as an open spike.

## 5. Loose ends from the findings loop (2026-11-30)

- **When an inconclusive verification intent closes.** In v1 the finding's verification state stays
  _inconclusive_ and the planner closes the intent by hand. v2: a rule (N inconclusive attempts, or a
  typed reason that makes more attempts pointless).
- **A fact that changes while it is being checked.** In v1 a positive fact check approves the fact as
  it stands. v2: record the wording the check ran against; if the operator edited or decided the fact
  meanwhile, store the result and show _checked an older wording_ instead of auto-approving.
- **Read-gate state after a compaction.** The post-compaction message (plan PC) does not tell a
  worker which linked intents it has already read. v2: add it as a contributor, so a compacted
  worker neither re-reads everything nor assumes reads it never made.

## 6. Is post-compaction injection needed at all?

v1 ships the post-compaction message (plan PC) behind a per-goal setting, on by default, as an
experiment the **operator** runs by reading attempts (no agent evaluates it; compaction is the
harness's job and is assumed to work). Evaluate, per harness **and** model, whether native compaction keeps what a session must
not lose: the intent's exact question and markers, how to end, a wind-down in progress, a pending
report id. Compare attempts with the setting on and off (each attempt records which it ran under,
its compaction count, harness and model): did the worker still answer the declared markers, end
correctly, and collect its report verdict?

If native compaction is good enough on both harnesses, **retire the injection**: remove the
contributors, the `after-compaction` brief and the setting, and keep only bit's own reactions (the
marker, the count, the handoff rule). If it is good enough on one harness only, make the default
depend on the harness instead.

## 7. Surface tree loose ends (2026-12-02)

Deferred while designing the surface tree (constraints and facts per node, pushed and inherited;
observations pulled per node). Idea stage, no plan yet.

- **Contradictions with approved constraints and facts.** Superseding compares observations with
  observations only. A worker observation that contradicts an approved constraint or an operator fact
  on the same node (50 req/s succeeding against a "20 req/s" rule; a lockout that no longer happens)
  goes unnoticed, and the stale rule keeps restricting every later intent. No design yet for how to
  detect the conflict or who resolves it.
- **The root block grows.** Constraints and facts are pushed down the whole ancestor chain, and an
  agent unsure where a rule belongs will tend to propose it at the host or target node, so that text
  reaches every prompt. v1 accepts the growth. v2: show the pushed size per node and give the planner
  or the operator a way to move a rule down the tree.
- **gRPC behind a path prefix.** A gRPC method hangs under the host as `grpc:/package.Service/Method`,
  not under the URL path it was served at. A gRPC-web or Connect gateway mounted at a prefix
  (`/api/grpc/…`, `/admin/grpc/…`) loses the prefix: two gateways on one `host:port` serving the same
  package merge into one subtree, and observations on the REST namespaces above the prefix (an auth
  note on `/api`) are not the method's ancestors. GraphQL, JSON-RPC and MCP keep their path, because
  their endpoint is a transport node under the REST chain. v2: hang `grpc:/` under the prefix's REST
  namespace when the path has one (the transport is then `<host>:<port>/api/grpc grpc:/…`), with a
  migration that re-hangs existing gRPC assets and their observation rows. Rare in practice; noted
  in `packages/contracts/src/surface.ts` and at the gRPC case of `operationIdentityOf`.
- **Many hosts: wildcard scopes (ST2 review 3, R1).** The surface tree and its two listings (the
  briefing's _API structure_ and `read_surface`) were designed around a target with one host, or a
  few. A wildcard scope (`*.example.com`) can give a target hundreds of hosts, and the 150-line cut
  keeps every host, every node an unfinished intent names, and their ancestors, before anything
  else, **outside the cap**. Measured on `7b41103d`: 400 hosts give a 401-line section (16.4 KB) in
  every planner briefing and in `read_surface({})` and `read_surface({depth: 0})`; 1,000 hosts give
  40.4 KB; 200 open intents on distinct nodes give 404 lines. On `ccec8d25`, before the cut kept
  hosts, the section was 151 lines whatever the host count. Left as is for v1 by the operator
  (2026-12-02): every host is listed. What v2 has to settle:
  - **The listing:** past the cap, print only the hosts this goal has an observation or an intent
    on and count the rest in one line (review 3's proposal), with `read_surface`'s paging cursor
    (planned for ST3) bounding `depth 0`.
  - **Constraints and facts per host:** a rule approved at the target node reaches every host's
    prompts; a wildcard scope wants rules per host family (`api-*.example.com`) without a node for
    each.
  - **The first-host rule:** an intent made on an empty tree gets the hosts its first observation
    tested (ST2 fix 2, F1); with many hosts recorded by an import before any observation, which
    hosts an intent names needs its own rule.
  - **Planning across hosts:** an intent names nodes on one target; the same weakness on fifty
    sibling hosts is fifty nodes. Whether an intent can name a host pattern is open.
    Since ST3a (2026-12-03) the listings fall back to hosts only from **76 hosts** that have anything under
    them, not 150 (ST3a review 1, F2); when built, let hosts that lead to an intent or observation take their
    line first, and consider moving a collapsed level's count onto its node's own line (S1), which halves
    what a level costs.
    When built, page `depth 0` (the host level) with ST3a's `after` cursor (1,000 hosts are 35 KB today).
    Written up at `STRUCTURE_MAX_LINES` in `apps/server/src/briefing/goalBriefing.ts`.

## 8. Verification intents (was findings-loop F7; moved to v2 on 2026-12-02)

A **Verify** action on a finding's page creates an intent whose job is to reproduce that finding
(`intents.verifies_finding_id`), operator-only in the first design (no planner tool). Moved out of v1
by the operator so the findings store and report (F6) land first. The full v1 sketch is in
`bit-plans/findings-loop/plan.md` §F7.

## 9. Reading a large node: paging order and the parent-node dodge (2026-12-08)

Moved to v2 by the operator on 2026-12-08 (ST5 F3, Follow-ups D review 1 R1-M1).

- **What v1 does (develop d3bbda91):** `read_node_observations` pages oldest-first, 100 a page. A cut answer
  says how many newer entries remain and the exact next call (Follow-ups C). The read-before-build gate
  refuses an intent on a node until every observation on it has been read (Follow-ups D).
- **Issue 1, paging order:** a reader that stops at page 1 sees the node's oldest work, not its newest
  (ST5: every planner and Sonnet worker stopped at page 1 before Follow-ups C). Newest-first is the
  alternative; oldest-first was kept because it keeps entries arriving between pages listed (ST4b RV-M1).
- **Issue 2, the parent-node dodge (R1-M1, Medium):** in 3 of 8 Follow-ups D review rounds the planner
  anchored its intent to the large node's empty parent instead of reading page 2. The plans were no worse
  but sat on a coarser node. Options: refuse once when the named node has no observations of its own and a
  child has unread ones, naming the children; or give the reader a short summary of a node's unread part
  (Follow-ups D's O1); or newest-first reads.
- Reports: `bit-plans/surface-tree/st5-report.md` §5 and §8 F3, `fud-review1-report.md`.

## 10. Worker progress checklist (2026-12-08)

Decided with the operator on 2026-12-08, scheduled for v2.

- **Why:** the operator wants to see at a glance where each running worker stands, and the worker should track its
  own steps. The list is **for the operator only**. The butler and goal agent keep working from the worker's
  transcript (`read_attempt`), which carries the detail they need to spot a worker going in circles or out of scope.
- **Chosen approach (option 1):**
  - Workers on both harnesses get a bit tool, `update_progress`, that sends the whole list: each step's text and
    status (pending, doing, done).
  - bit stores only the latest list per attempt.
  - The goal page shows it on each running worker's card; the attempt page shows it above the transcript.
  - On Resume or a compaction re-send, bit gives the worker its last list back.
  - No other role is given the tool or reads the list.
  - Claude Code's built-in task list is switched off for workers, so a worker keeps one list. Pi has none built in.
  - The worker's prompt asks for a list at the start and an update when a step changes.
- **Rejected:**
  - The same tool with nothing stored, the page reading the last call from the transcript: every goal page load
    would open each running worker's transcript, and after a compaction the worker may lose its list.
  - Steps derived by bit from the worker's tool calls: bit's outline, not the worker's own plan, so it does not
    help the worker track itself.
- **Measured:** in ST5, none of the 81 Claude Code worker, planner and triager sessions (Haiku, Sonnet) used Claude
  Code's built-in list unprompted.
- **Open for the v2 design:**
  - how often Haiku and GLM actually update the list (measure);
  - its look on the worker card at tablet width;
  - whether an ended attempt keeps showing its last list.

## 11. Waiting out a usage limit (2026-12-26)

Carried over from day 26 of the deleted `sprint-roadmap.html`. Not designed, not started. What was accepted in 2026-10 is in
`DECISIONS.md` §6, "`UsageLimitRecoveryWorker`" and "usage-limit fallback across models and harnesses";
those notes name OpenCode, which bit no longer drives.

- **Today:** nothing in bit knows a spent quota from any other failure. A planner stage or worker that runs
  into one fails, and nothing starts it again when the limit resets.
- **Wanted:** the attempt ends as a usage limit with its reset time, the operator sees it, and after the
  reset a **new** attempt takes the work. The wait survives a server restart.
- **Open:**
  - what Claude Code and Pi each report when a quota is spent, and whether the reset time is in it (z.ai:
    code 1308 is a spent quota, 1302 only the request rate; its reset times are GMT+8);
  - whether waiting is on by default;
  - moving to another model or harness instead of waiting. Accepted in `DECISIONS.md` as an ordered list,
    the roadmap kept it for later.

## 12. Discord notifications (2026-12-26)

Carried over from day 28 of the deleted `sprint-roadmap.html`. Not designed, not started. Accepted on 2026-10-18 in
`DECISIONS.md`, "notification subsystem": Discord first and only, sent through the existing outbox.

- **Why:** the operator learns that something waits for them only by having bit open.
- **Wanted:** a message for a new finding, for something that joins the Needs you page, and for a spent
  quota (item 11), each with a link back to bit. A message that could not be sent is kept, sent after a
  restart, and shown as failed meanwhile.
- **Open:** webhook or bot; one channel per target or per kind of message; what the link points to when
  Discord is read on another device.
