# The agent conversation — API design

> **2026-11-21 (goal port C1): historical as to harnesses.** bit no longer drives OpenCode;
> its harnesses are Claude Code instances (`HARNESS_INSTANCES`) and Pi. What this document
> says about OpenCode records the design and measurements of the time, not current behaviour.

> **2026-11-06:** the pre-execution policy gate this document mentions was removed at the
> operator's request, to be redone later. See the "Policy gate removed" entry in
> `docs/superpowers/plans/2026-11-03-a6-chat-revamp-breakdown.md`; the last commit with the
> gate is `635c1fc`.

> Eight slices that turn the mock-driven importer chat into a real one — written for the
> importer, built so the goal agent and the worker attempt inherit it rather than repeat it.
> See "The generic spine" for what is shared and where the sharing honestly stops. Written
> after slice 1 shipped, so S1 records what was built rather than what was planned.

## State of play — 2 Nov 2026

**Merged to `main`**, each verified green at merge:

| Slice | What landed                                                                                                                                               |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1    | The session index (`import_sessions`, `0024`/`0025`)                                                                                                      |
| S2    | `LiveAgentSessions` extracted from the goal path; the importer session outlives its turn; no-clock credential; `ended_at`/`ended_reason` (`0026`/`0027`)  |
| S3    | Open and continue a conversation; citable pages; the in-flight guard; `0028`/`0029`                                                                       |
| S3.5  | The Reasoning column, resolved options reaching `createSession` and recorded                                                                              |
| S4    | Live narration — a fourth `import` tag on the narration bus                                                                                               |
| S5    | `scope.entry.added` and `asset.imported` on the feed, folded into their calls                                                                             |
| S6    | Replay from the harness, and resuming a session this process no longer holds                                                                              |
| S8    | One list of every agent session, under Operations                                                                                                         |
| S7a   | Recovery tells the truth after a restart: `activity` on `SessionStatus`, the `abandoned` answer                                                           |
| S7b   | The continuation turn: resume for the two conversations, a replacement attempt for a worker, the cap, the outbox dispatcher, the opt-out                  |
| S8.x  | The list's three reporting gaps: importer liveness is "this process holds it" (`ScopeImporter.holds`), three states named, `goal_sessions.model` (`0030`) |
| S7c   | The three stale-answer defects: Claude Code's `abandoned`, OpenCode's outcome-per-turn, `narrated` cleared on an accepted steer                           |

Gates on `main`: **1540 server · 455 web · 84 DOM · 971 persistence**, migrations contiguous `0001`–`0030`.

**In flight:** nothing. S7 is complete, and so are the three defects S7a and S7b recorded
against settlement and recovery — each one is a stale or missing answer being believed, and
each is now either answered or suppressed at its source. All three entries under Known
defects record what shipped.

**Still to do:**

1. **Narrow the importer session's tool set.** Recorded under Known defects. The three MCP tools are the only ones that can _write_, but the session also holds whatever else the harness gives it — a live run used `Bash` to `curl` a page. The gated directory is the control and always was; the sentence we showed the operator was what was wrong, and that is already corrected. The fix is `allowedTools` on `createSession`, done with a live import to verify against, because the live run reached for `curl` rather than `WebFetch`.
2. **The end-to-end pass**, now possible on both drivers.

## The end-to-end pass — 2 Nov 2026

Driven through the browser and the API against `main`, on
`zai-coding-plan/glm-5.3-flash`. **It found one defect, and it was one no test could have
found**: `0031`'s entry below. The Agent sessions route answered `500` and startup reconciliation
failed on every target, on a database that reported itself fully current, because a renumbered
migration had never run. 1588 tests passed against a schema a real upgrade never produces — every
migration test builds forward from a chain prefix, so none of them could see it.

Confirmed working, in the browser unless noted:

- The sessions list: three states, the recorded model, the derived tally, and a row click opening
  the conversation.
- **An importer session reads `live` while idle between turns** — slice 2's property, finally
  visible rather than inferred.
- Replay after a restart, showing the operator's own words with the server's framing trimmed, and
  saying plainly that replayed messages carry no call ids, so a call and its result are not paired
  as they are live.
- Resume: same harness session, new import id, explained accurately on screen.
- **The citable-pages rule**: a URL on its own line was added and named back to the operator
  ("Added as a page this import may cite: …"); one buried in prose was silently excluded.
- **A page that cannot be fetched produces no entries at all.** Given an unreachable URL _and_ the
  same scope written in prose in the same message, the importer recorded nothing and reported why.
  There was nothing it could honestly attribute, and it did not fall back on the operator's
  say-so. D15's "every link failing is not an error state" is observed: the import settled
  `finished` with the model's own account.
- The write path end to end against a real page: three entries and three assets, each citing the
  page it was permitted to cite, down to the bullet it came from.
- Records on the feed with their D3 receipts, and the leading "earlier in this session" group
  carrying its own explanation after a reload.

Not exercised: a refused tool call, a retried asset call, and the `fresh`-session fallbacks — all
test-only, as recorded below.

## What has been verified against live agents, and on which driver

This matters because several claims in this document were wrong until someone ran them.

- **Claude Code (`claude-sonnet-5`)** — live narration with real timings (prose under the right message before the turn settled); records folded into their calls, including across a no-op; replay and resume across a real server restart, with the agent quoting its earlier reply.
- **OpenCode (`zai-coding-plan/glm-5.3-flash`)** — open, continue, and resume across a restart that killed the `opencode serve` holding the session, with the resumed agent quoting _both_ earlier replies verbatim; `turn.reply` **and** `turn.thinking` reaching the feed keyed by `importId` (Claude Sonnet emitted no thinking, so that had been test-only); `scope.entry.added` carrying `importId: null` for an operator's own entry, confirming the isolation rule; the recovery sweep's before/after on a real abandoned session.
- **S7b's whole cycle, on the same instance** — a conversation interrupted mid-turn by a graceful restart, terminalized, queued on the outbox, dispatched as a resume of the same session, and answered: the agent called `read_scope` first, said what had and had not been recorded, and carried on from where it was cut off. The operator's switch was exercised on the same database in both directions, and `spike/continuationSummaryProbe.ts` read the summary off that real transcript for a session its own process never opened.

- **S7c's three fixes** — Claude Code answering `abandoned` for a transcript it holds, with
  an unknown id still `missing` (`claudeAbandonedProbe.ts`, `claude-sonnet-5`); OpenCode's
  `time.busy`/`time.idle` reading on a session interrupted on its **second** turn, where
  `continuationTrigger` moves from `none` to `owed` (`secondTurnStatusProbe.ts`,
  `zai-coding-plan/glm-5.3-flash`); and the whole cycle A-against-B over the browser API —
  the same sequence run with the comparison reverted and with it in place, queuing nothing
  in the first and dispatching a resumed session in the second, with the agent telling the
  interrupted turn from the completed one. The `narrated` fix is **test-only**: it needs a
  steered planner round, and nothing creates one over HTTP without a goal agent driving it.

**Not observed live:** the `fresh`-session fallbacks (a swept transcript, a metadata-only transcript, an ungated directory), a refused tool call, a retried asset call, and **the worker continuation's end-to-new handoff** — nothing creates an intent over HTTP, so a live worker continuation needs a planner round first. All test-only, and all say so.

## Environment notes, rediscovered too many times

- The browser reaches the control plane **same-origin through vite's proxy**; the server serves **no CORS headers**, so the Connect screen's Server URL must be the vite origin, never the API port.
- The stored server password is an **argon2id hash and unrecoverable**. Set `BIT_PASSWORD` at boot to know it.
- `preview_*` tools are unreliable here. **Headless Chrome over CDP works.**
- A synthetic `el.click()` does **not** fire Svelte handlers — dispatch a real mouse event.
- `bun run format` rewrites `sprint-roadmap.html`, which is the one file `format:check` is expected to fail on. Do not run it.
- A dev server may be serving a **git worktree rather than the main checkout** — check `/proc/<pid>/cwd` before trusting a measurement.

## Intent

The scope importer is today a **single-turn batch job**: `createTarget` prompts it once, it
reads the links it was given, writes entries, and the session is destroyed. The Assets
screen now has a chat around it (`ImporterChat.svelte`, whose D1–D7 are the
design reference `.superpowers/design-refs/A6 Auto-load.dc.html`), and every interactive part of that chat is mock:
the composer, the prose, the streaming cursor, the tool rows, the history.

These six slices replace the mock with a server, in an order where each one can be merged
on its own and each one unmocks a named piece of the screen. They do not change what the
importer is _for_ — D13's gap between an import and the first execution stays, the
operator's review stays the only control on an imported scope — they change how long it
lives and how much of it a browser can see.

## What is pretending, and what each slice unmocks

| Screen element                         | Source today                | Becomes real in |
| -------------------------------------- | --------------------------- | --------------- |
| Session picker (D5)                    | `GET .../importer-sessions` | **S1 — done**   |
| "Continue that session" strip (D1)     | same route                  | **S1 — done**   |
| Composer (D4)                          | inert; `mockImporter.ts`    | S3              |
| Agent prose, streaming cursor (D3)     | `mockImporter.ts`           | S4              |
| Tool-call rows and their receipts (D3) | `mockImporter.ts`           | S5              |
| Replayed history, tombstone (D6)       | `mockImporter.ts`           | S6              |

## The generic spine, and where it honestly stops

There is already a long-lived agent session in this process, and it is not the importer:
`plan/goalConversation.ts`. It is created on the operator's first message, prompted again for
every message after it, holds its credential and its MCP registration in a per-session `Scope`,
and ends when something closes that scope or when the process dies. Its module header is a
written argument for every one of those choices.

**The importer is the second of four, and the worker and planner are the other two.** So the
instruction for S2 is _extract_, not copy. A transliteration would produce the second of four
copies of the same lifecycle, and the fourth is the one nobody will reconcile.

### What is genuinely one implementation

A service — call it `LiveAgentSessions` — owning the part of a session that is about
**authority and lifetime**, and nothing about what the session is for:

1. **The registry.** `id → { scope, harness, sessionId, instanceId, model, narrator }`, plus
   the per-id `Semaphore` that guards opening. A scope in no map is a scope nothing can close,
   and a review already measured that bug on the goal path: two concurrent first messages, two
   sessions, the loser's credential and registration alive until process death.
2. **The acquire order**, because each step rules out the next step's ambiguity: gated
   directory → session → credential → MCP registration → prompt. A failure at any step closes
   the scope, which revokes the credential and unregisters the server — including when the
   _next_ step is what failed.
3. **`closeSession`.** Narrator interrupted first, so nothing is published for a session whose
   credential is about to go; then the scope; then a belt-and-braces revoke whose expected
   answer is zero and whose non-zero answer is a logged bug rather than a handled condition.
4. **The layer finalizer**, closing every session still open, which is what makes "no longer
   than the process" true.
5. **The session index.** One row per session, written before the session exists and marked
   once the harness confirms it — `goal_sessions` (`0021`) and `import_sessions`
   (`0024`/`0025`) are already the same table twice.
6. **The chat.** `Chat.svelte` is already generic: groups plus a `separator` snippet, with the
   group's subject an opaque type parameter. `RoundProse`, `rowsFor`, the record-versus-activity
   distinction and the folding of a tool result into its call are shared with it.
7. **The restart sweep** (S7): terminalize every non-terminal run _first_, then dispatch.

### What stays per-surface, as a descriptor rather than a fork

Role and endpoint URL; credential kind and lifetime; `multiTurn`; the prompt assemblers, opener
and follow-up; the grouping rule; whether there is a settlement; and the continuation shape. The
four role endpoints already exist and `authMiddlewareFor` already refuses a grant whose tag is
not the role it serves, so "which tools this session can reach" is a property of the
registration rather than of a filter — that part needs no generalising, only passing through.

### Where the abstraction stops, and this is the important line

**A worker attempt is not a conversation.** It is supervised, it has an attempt identity, a
fence, a settlement table and an outcome; it is prompted once and nobody is on the other end of
it. It shares the spine's _authority lifetime_ — scope, credential, registration, close — and it
shares none of the conversation semantics: no follow-up assembler, no chat grouping, no
composer.

So the spine owns **how long a session's authority lives and who can end it**. It does not own
what a session means. An abstraction that tried to own both would have to invent a settlement
for a goal conversation and a composer for a worker, which is exactly the failure
`Chat.svelte`'s own header records having already been caught once.

---

## S1 — The session index · _shipped_

`import_sessions` (migration `0024`), one row per import: `import_id`, `target_id`,
`harness_session_id`, `harness_instance_id`, `model`, `started_at`, and `session_created_at`
(`0025`). `GET /targets/:id/importer-sessions` lists the rows the harness confirmed
creating, newest first, each with a derived tally.

Two things it settled that the later slices inherit:

1. **The row is written before the session exists**, and marked once `createSession`
   returns. The attempt rows' arrangement, for their reason: an id recorded first cannot be
   lost to a crash, and an unmarked row is one the list refuses to offer for a resume. A
   crash between creation and the mark hides a real session and never offers an unreal one.
2. **Tallies are derived, not stored** — from `scope.entry.added` events and `asset_imports`
   rows joined on `caller_scope = <target>/import/<importId>`. `ImporterTally.messages` is
   typed `0 | null`, because nothing counts messages and the type should not be able to
   claim otherwise.

**Handoff constraint, and S3 must honour it:** a continued session's writes are only visible
to those tallies if they carry an import id the index knows. A second turn either reuses the
original `importId` or inserts a new `import_sessions` row — otherwise the tally on the
picker silently stops counting.

---

## S2 — A session that outlives a turn

### What it is

One line is deleted and the question it was answering has to be answered differently.
`scopeImporter.ts` forks each import into the layer's own scope, then:

```ts
Effect.onExit(() => Scope.close(scope, Exit.void));
```

The inner `scope` holds the credential and the MCP registration. `onExit` fires when the
fiber finishes — which it does immediately after `waitForIdle` returns and the closing report
is read. **So the importer's authority is destroyed at the end of its first turn, by
construction.** There is nothing to send a second message to.

This slice is entirely about authority. It writes no UI.

### S2.1 — The session is `multiTurn`, and the lifetime is a per-session `Scope.Closeable`

`createSession({ multiTurn: true })`. On OpenCode this changes nothing — a session lives in
the harness's own server and outlives every turn regardless. On Claude Code it is the whole
difference: a session **is** an open `query()` held by this process, and the pump closes it
when the last accepted message produces its `result`.

The inner scope stays, and so does the reason it is not the caller's (`Scope.make()`, because
the caller is an HTTP handler about to answer). What changes is who closes it: a map from
import id to `{ scope, harness, sessionId, instanceId, model, narrator }`, which is
`goalConversation.ts`'s `live` map with an import id as its key.

**A scope in no map is a scope nothing can close.** That is not a hypothetical: it is the bug
a review measured against the running server for goal conversations, where two concurrent
first messages opened two sessions and `live.set` kept one — leaving the loser's credential
and registration alive until process death. So S2 takes the same permit (`Semaphore` per
import id, re-read inside it) and takes it for the same reason.

### S2.2 — The list of things that close it, and it is the whole list

1. **The operator ends the session.** A route, and the only intentional close.
2. **This layer's finalizer**, which closes every scope still open. A `SIGINT` ends every
   importer conversation, which is what makes "no longer than the process" true.
3. **A prompt the harness refuses.** `goalConversation.ts`'s `deliverInto` closes the session
   when `prompt` fails, so the _next_ message opens a fresh one rather than failing the same
   way forever. On Claude Code that case includes a session whose query has closed.

**No idle timeout**, and that is a decision rather than an omission. The goal path's header
makes the argument and it transfers without modification: an idle conversation costs an entry
in a map and, on Claude Code, one parked `query()` whose generator is waiting on a promise;
neither accumulates with time and both die with the process. A timeout would introduce the one
failure this design exists to avoid — a conversation that stops working for a reason the
operator cannot see — in exchange for releasing memory bounded by the number of imports an
operator has open. If a bound is ever wanted it is a count, not a clock.

### S2.3 — The credential loses its clock

`IMPORT_LIFETIME_MS` is 30 minutes, chosen as a backstop that could not expire mid-import
when an import was one batch of page reads. A conversation the operator leaves and comes back
to blows through it, and the symptom is the worst available one: the session is alive, the
chat accepts a message, and every tool call is a `401` the operator cannot see a cause for.

**Issue it without a clock expiry, as a goal's is.** `McpCredentials.issueWithoutExpiry`
currently accepts a goal binding and only a goal binding — its parameter type is what enforces
that — so S2 widens it to accept an importer binding. Not "lengthen the lifetime": a longer
clock is the same failure further away, and the reason a goal's has no clock is that the
bounds in S2.2 are better bounds than a clock is.

Rejected: **reissue per turn.** The token is carried in the MCP registration's
`authorization` header, so a new token means unregistering and re-registering the server
every turn — churn, plus a window in which the session has no tools, in exchange for a
shorter grant on a session the operator is actively watching.

### S2.4 — `import_sessions.ended_at`, which is the one thing this adds beyond the goal path

A goal's no-expiry credential has a second gate behind it: `store.checkGoalAuthority` refuses
every write under an ended goal, so even a leaked grant writes nothing. **An import has no
such gate** — the importer toolkit writes under `caller_scope = <target>/import/<importId>`
and nothing consults a status — so a no-expiry importer credential whose scope was somehow
not closed is a grant with nothing behind it.

So: `0026_import_session_end` adds `ended_at` to `import_sessions`, set when the session is
closed, and the importer toolkit refuses a write whose import has ended. This is the direct
analogue of `checkGoalAuthority`, it costs one column and one `WHERE`, and it makes the
durable record of "this conversation is over" the same object the picker already reads.

It also pays for itself on the screen: `ended_at` is what lets the picker mark a session
closed instead of inferring it from the absence of a live entry in this process's memory.

**Amended: `ended_at` alone conflated two events, so `0027` records why.** Every close stamps
`ended_at`, the layer finalizer's included — so as first built, a graceful shutdown ended
every open import (and refused its writes forever) while a crash ended none, and S7 could
never continue a gracefully restarted import. `0027_import_session_end_reason` adds
`ended_reason`: `operator` | `shutdown` | `refused` | `open_failed`, written with `ended_at`
by the first close and never cleared. **The toolkit refuses writes only on `operator`**, the
one case where the authority is genuinely over; the other three are this process letting go,
and the credential behind them is already gone with the in-memory grant.

The rule: `ended_at` plus `ended_reason` describe one _authority period_. A session may have
several, and **the import id is what changes between them** — a later opening gets a new
import id and a new row rather than reviving an ended one. The index still reads them as one
session, because it groups by `harness_session_id` and tallies across every `caller_scope`
of the session. S3.3's reuse of the import id is _within_ one authority period.

### S2.5 — Reviving a session, and what each harness actually keeps

**Researched rather than assumed, after an earlier draft of this section got both drivers
wrong.** The sources are the installed `@anthropic-ai/claude-agent-sdk@0.3.310` declarations,
OpenCode 2.x's own source, and T3 Code's Claude adapter, which has shipped this for a while.

Within a process, nothing needs reviving: an idle `multiTurn` session is promptable, which is
S3.

Across a **close**, revival is real on both drivers. The harness still holds the session and
its messages; what was lost is ours — a credential from an in-memory map and a registration.
Reopening is reissue, re-register, prompt.

Across a **restart**, revival is _also_ real on both drivers, and the reason is the same in
both cases: the conversation was never ours and was never in memory.

|                                       | Claude Code                                                                                                                                                            | OpenCode                                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Where the conversation lives          | the CLI's own JSONL transcript under `~/.claude/projects/<dir>/<id>.jsonl`                                                                                             | one SQLite file at `$XDG_DATA_HOME/opencode/opencode.db`                                                                    |
| Read its messages after a restart     | yes — `getSessionMessages`, which searches every project when given no `dir`                                                                                           | yes — the messages route is a plain row read with no location middleware                                                    |
| Continue the conversation             | yes — a **fresh** `query({ options: { resume: id } })`. The SDK's own `forkSession` doc says the result is "Resumable via `query({ options: { resume: sessionId } })`" | yes — `POST …/prompt`. Session lookup, admission and model context are all DB reads; nothing in-memory is required          |
| Auto-resume a turn that was in flight | no                                                                                                                                                                     | **not for us** — the sweep runs only when a lifecycle is attached, which is `--service` mode only; we spawn `serve --stdio` |

**So "a Claude Code session does not outlive the process that spawned it"
(`claudeCodeClient.ts:1630`) is true of the live `Query` handle and false of the
conversation.** The SDK offers no re-attach to another process's query — control requests,
stream input and close all travel over the open stream — but it offers `resume`, and we have
never passed it. The non-use is ours, not the SDK's. The matching OpenCode comment in the same
file is simply wrong: a fresh server finds the session by primary key.

**MCP re-registration is not an obstacle.** `Query.setMcpServers` is a control request valid on
any live query, not only the one that first registered — so a resumed session can be given a
fresh bearer token. T3 Code does exactly this, and strips `mcpServers` out of the query options
for our reason: the SDK would pass them as an inline `--mcp-config` argv that any local user can
read. Our `registerMcpServer` seam is the right shape; what it lacks is the ability to run
against a session this process did not create (`recordFor` refuses the id), plus the
already-recorded gap that a late registration never re-pushes (§24.2).

**What this slice does with all that: nothing yet, deliberately.** S2 keeps a session alive
within one process, which is the whole of what S3 needs. Resume is a capability we now know we
have, and it belongs to S6 — where the question is already on the table as `Retained | NotHeld`
— because that is the slice that reads a session the operator came back to.

What S2 must do is **stop asserting the false thing**: the comments that say a session cannot
outlive the process are corrected in place, so S6 does not inherit a reason not to try.

### Caveats to carry into S6, each from the source

- **The import's directory must still exist.** OpenCode resolves a prompt through the session's
  _stored_ directory and answers `LocationNotFoundError` if it is gone. Our import directories
  are per-import under the fleet root, so a swept directory is a session that reads but cannot
  continue. Verify before relying on resume.
- **`sessionId` cannot be reused as a resume.** Passing `sessionId` for an id that already has
  turns fails "already in use"; turn two onward must pass `resume` instead. T3 Code decides this
  from a persisted turn count.
- **A resume can raise a dialog.** The SDK can answer a resume with a `resume_return`
  user-dialog — a compaction question — which has to be answered or the resume stalls.
- **A session killed before its first prompt was saved** leaves a metadata-only transcript that
  can be neither resumed nor created. The fallback is a fresh session plus a summary.
- **OpenCode's database filename depends on the build channel** (`opencode-<channel>.db` outside
  `latest|dev|beta|next|prod`, and `OPENCODE_DB` overrides both), so a channel change makes old
  sessions unreachable rather than missing.
- **Retention is the harness's.** Claude Code sweeps transcripts on `cleanupPeriodDays`; the
  default is not stated in the declarations. This is DECISIONS §8 as already accepted: the
  conversation history is the harness's and we keep no copy.

### A thing we are not building here, and the rule it would break

T3 Code's threads _appear_ to survive a reboot and carry on working. They do not: every
in-flight run is terminalized on boot with "cancelled because the server restarted", and a
project setting (`continueThreadsAfterServerUpdate`, default on) then dispatches a synthetic
`"Continue where you left off."` user message, with a note listing the cancelled background
work, capped at three chained continuations. The seamlessness is an automatic new turn, not a
resurrection.

bit should not take that for **worker attempts**: it is an agent resuming offensive work against
a target with no operator present, and `agentHarness.ts` already holds the opposing rule —
carrying work on after an interruption means a new attempt identity. Whether it is wanted for a
_conversation_ — importer or goal — is a separate decision, outside these six slices. If it is
ever taken, the dispatcher belongs on the transactional outbox (migration `0013`), which is
built and has no dispatcher; that is what it is for.

### Done criteria

- [ ] `createSession` is called with `multiTurn: true`; a test asserts the flag reaches the
      client.
- [ ] A per-import `live` map holds the `Scope.Closeable`; a `Semaphore` per import id guards
      opening, re-read inside the permit.
- [ ] A test opens two concurrent conversations on one import and asserts one session, one
      credential and one registration.
- [ ] `issueWithoutExpiry` accepts an importer binding; the importer's credential has no clock
      expiry; a test asserts a call succeeds after `IMPORT_LIFETIME_MS` of simulated time.
- [ ] Closing a session revokes the credential and unregisters the server. A belt-and-braces
      `revokeImport` after the close logs an error on a non-zero count, as `closeSession` does
      for goals.
- [ ] The layer finalizer closes every open session; a test asserts zero live grants after the
      layer is released.
- [ ] A refused `prompt` closes the session, so the next message opens a fresh one.
- [ ] Migration `0026_import_session_end` adds `ended_at`; set on close; the importer toolkit
      refuses a write under an ended import; `bun run test:persistence` covers both paths.
      _Amended by `0027`: the refusal is for an `operator` end only (S2.4)._
- [ ] `GET .../importer-sessions` reports `ended_at`.
- [ ] The two comments asserting a session cannot outlive the process — the Claude Code
      sentence at `claudeCodeClient.ts:1630` and the OpenCode claim beside it — are corrected
      to say what is actually true: the live handle dies, the conversation does not. S6
      inherits no reason not to resume.
- [ ] **No idle timeout exists**, and the module header says why.
- [ ] A single-link import through `createTarget` still behaves exactly as before: it writes
      its entries, settles `finished`, and its closing report still reaches the toast. The
      session now stays open afterwards, and that is the only observable change.

---

## S3 — Send a turn

### What it is

`POST /targets/:id/importer-sessions/:importId/messages`, carrying the operator's text. The
composer stops being decorative (D4).

### S3.1 — Two prompt assemblers, not one

`assembleImporterPrompt` carries the rules, the tool list and the links. A second message must
not repeat them: the session already has them in its context, and a resent preamble is both
waste and a contradiction risk. `plan/goalPrompt.ts` has the shape — `assembleGoalFollowUpPrompt`
beside the opener — and `importerPrompt.ts` grows the same pair.

### S3.2 — Delivery is a `steer` at `queued` urgency

The same seam and the same reasoning as a goal message (DECISIONS §24.1): work in flight
finishes, then the message runs. `preemptive` would cut off a tool call the agent was about to
report on, and an operator typing a second message has not asked for that.

### S3.3 — The same import id within one authority period, a new one per opening

A second turn in a live conversation writes under the same `caller_scope`, so the picker's
tally keeps counting. A new `import_sessions` row per _turn_ would be wrong: the row is a
session index, and one session would then have several.

**But a new opening is a new import id**, and that is the correction S2's review forced.
`ended_at` plus `ended_reason` describe one _authority period_, not a session: a session may
have several, and the import id is what changes between them. So "the session was closed, the
operator sends another message, a fresh one opens" mints a new id rather than reviving the
ended one — `ended_at` is never cleared, and a fresh session under an ended id would have
every write refused.

The **tally** absorbs this for free: the session query groups by `harness_session_id` and the
tally counts across every `caller_scope` of the session, so a new id per opening keeps counting
correctly.

**The session row does not, and an earlier draft of this section was wrong to say it did.**
Until S6's resume lands, a reopen is a _new harness session_, so the picker gains a second row
and the composer moves to it — one conversation shown as two. That is the honest degradation
and the picker should not pretend otherwise. It becomes genuinely free only when a reopen can
resume the same harness session, which is S6.

**Half of that cost is now gone, and S6 says which half.** When the harness still holds the
session and resolves it in a directory this server gates, a reopen passes `resume` and the
successor import runs on the **same `harness_session_id`** — so the session index, which
groups by that column, shows one conversation as one row again, the composer stays on it, and
the tally keeps counting. The accepted turn says `conversation: "resumed"` rather than
`"opened"`, and the chat's thread continues rather than starting over.

**The import id still changes, and that half is not a degradation.** An import id names one
_authority period_: the credential behind the old one died with the process that held it,
`ended_at` is never cleared, and a fresh session under the old id would have every write
refused. A new period gets a new id and a new row. That was never the cost the picker paid —
the index groups by session and tallies across every `caller_scope` of it — so there is
nothing left to pay off.

**What remains is the case the harness cannot answer for**: a swept transcript, a session
killed before its first prompt was saved (neither resumable nor re-creatable), a session the
harness resolves in a directory this server does not gate, or a harness that could not be
asked. Each of those is still a new session and still two rows, and the replay says which and
why before the operator types — `ImporterConversationView.continuation`, which is `resume` or
`fresh` and never a guess.

### S3.4 — A session the operator opens with no links

Today an import exists because `createTarget` was given links. The Assets screen's composer can
open one with none: no links, no opener full of URLs, just the operator's message. `start` must
stop treating zero links as `{ _tag: "none" }` on this path — that answer belongs to the
create-target route, which asked a different question.

### S3.5 — Model options, decided here

`ScopeImportRequest.choice` carries an instance and a model and deliberately no `modelOptions`:
reasoning depth on a single-turn extraction session was a control for nothing, and the field was
plumbing with no caller. **A multi-turn conversation makes it a control for something**, which
is why this is the slice that decides. The recommendation is to add it: the picker on the Assets
screen already renders an options column for every other harness surface (`HarnessChoice.svelte`),
and an importer that is now a conversation is no longer the odd one out. If it is added,
`ImportModelDraft`'s comment explaining its absence is deleted rather than left to contradict the
code.

### Done criteria

- [ ] The route exists, is authenticated like its neighbours, and refuses an unknown or ended
      import with the refusing component's own sentence.
- [ ] A follow-up assembler exists; a test asserts the second prompt carries no copy of the
      rules or the link list.
- [ ] Delivery is `steer` at `queued`; a test asserts the urgency.
- [ ] A conversation opened from the Assets screen with no links works and is not answered
      `none`.
- [ ] A second turn's writes appear in the session's tally.
- [ ] The composer in `ImporterChat.svelte` posts to the route and clears on acceptance; its
      disabled states (no harness, stranded session, ended session) come from the server.
- [ ] Model options: either on the wire with the picker's column live, or a one-paragraph
      record of why not.

---

## S4 — Live narration

### What it is

`AgentHarness.sessionEvents` → the in-process narration bus → the chat. D3's prose and the
streaming cursor.

### S4.1 — Reuse `RunNarrations`, do not invent

The goal conversation forks a narrator per session into that session's scope and drains
`sessionEvents` onto the bus; `plan/goalNarration.ts` is the whole of it. The importer gets the
same narrator in the same scope, which also means S2's close already interrupts it — and
interrupts it _first_, so no entry is published for a session whose credential is about to go.

### S4.2 — This reverses half of D16, deliberately

D16 says the progress panel shows tool calls and nothing else, and `import/progress.ts`'s header
argues that narration _cannot_ be rendered because it is never captured. **That argument was
about the panel, and the chat is not the panel.** A single-turn batch job with no operator on the
other end has nothing to narrate to; a conversation does. So S4 subscribes, and D16's statement
is amended in the design record rather than quietly broken: the panel keeps its call list, and
the chat shows prose.

The closing-report read (`messages` after `waitForIdle`) stays as it is on the create-target
path, because that path still has no browser attached.

### S4.4 — Narrated tool rows stay, and that shrinks S5

Tool calls and their results arrive on the **same narration stream** as prose, so turning the
narrator on put them in the chat whether or not anyone asked. They stay: the goal chat shows
them the same way, and building a filter to hide information the operator wants — then deleting
that filter one slice later — is work in both directions for nothing.

So **S5's remit narrows** to what narration genuinely cannot give: the durable _records_
(`scope.entry.added`, `asset.imported`) and the pairing of a record with the call that wrote it.

### S4.5 — The cursor clears on the server's status, because the stream has no idle signal

S4's done criteria said the cursor "clears when it idles", which assumed the narration stream
could say when a turn was over. It cannot. The page polls the import's own `running` status
instead, so the cursor can stay on for up to one poll interval (~900ms) after the agent's last
word. Treating silence on the stream as idle would be a guess, and a cursor that vanishes
mid-sentence is worse than one that lingers.

### Done criteria

- [ ] A narrator fiber per session, forked into the session's scope, interrupted before the
      scope closes.
- [ ] `turn.reply` and `turn.thinking` reach the chat; thinking renders collapsed and labelled,
      as the live transcript already does.
- [ ] The streaming cursor shows while a turn is in flight and clears when it idles.
- [ ] A stream that ends does not end the conversation: a log line, and the next message still
      reaches the session.
- [ ] D16's amendment is written into `2026-10-31-target-scope-design.md`.

---

## S5 — Tool rows on the feed

### What it is

`scope.entry.added` and `asset.imported` are real `EventKind`s (`event.ts:169` and `:144`) that
are not members of `LIVE_ITEM_KINDS`, so they cannot reach a chat. S5 adds them, carrying the call _and_
its result, because D3's receipt reads `→ entry 1 created`.

### S5.1 — The pairing gap, fixed at the source

`add_scope_entry` on an entry that already exists returns `created: false` and **writes no
record**. A feed that pairs the Nth call with the Nth record then shifts every later pair. Two
candidate fixes:

- Emit a record for the no-op case, with `created: false` on it. The feed pairs by position and
  the row reads "already in scope", which is both true and useful.
- Pair by an explicit id rather than by position.

The first is preferred: it fixes the data rather than teaching every reader to compensate, and
"the agent tried to add something already there" is information an operator reviewing an import
wants.

**Built that way.** `addScopeEntry`'s no-op branch appends a `scope.entry.added` naming the
existing entry, with `created: false`, and touches nothing else; the added branch now says
`created: true`. The session tally (`selectImportSessions`) counts only records whose `created`
is true or absent, so the no-op record does not inflate the picker's figures. The no-op branch
writes for every caller, the operator's Scope tab included — the store does not distinguish
them, and an operator's no-op is no less a fact.

**The asset side had no no-op gap.** `importAsset` already appended `asset.imported` with
`created` read off the insert, for a host new or already known. What it does not record is an
**exact retry** — the same `operation_id` replays the stored receipt and writes nothing — and that
is idempotence working, not a gap: a record there would claim a second write that never
happened. A **refused** write of either kind likewise has no record (the transaction rolls back).
For those two cases only, the reader does compensate, and from the call's own result rather than
a guess: `pairWrites` skips a call whose result is `failed` or says `replayed: true`. Neither is
a case the data can fix.

### S5.2 — Nothing links a record to the message it answered

This is the question D6 surfaced and the one S5 has to answer rather than discover. After a
reload, records are durable and the harness's messages may not be, and nothing on the wire says
which message a record answered — so `importerChat.ts` puts unattributed records in a leading
"earlier in this session" group rather than guessing by timestamp (`LiveItem.at` is documented as
not an ordering key).

If per-turn placement is wanted, the wire must carry it: a turn ordinal on the record, minted
when the message is accepted and stamped on every write under it. That is a column on
`scope_entries` and `asset_imports`, or a side table.

**Decided: no turn ordinal.** The leading "earlier in this session" group is honest, already
built and already labelled, and a turn ordinal is a durable schema cost for a cosmetic grouping
on a screen whose durable half — the entries themselves — is reviewed on the Assets list anyway.
This is a ruling, not a deferral; do not reopen it without a use beyond grouping.

The ruling covers records after a **reload** only. Live records already sit under the message
they answered: `importerFeed` places narration by publish-order floor against each operator row,
and a record arriving live lands among the narration around it, so it is grouped with the call
it answered and folded into it. A reload has no narration to place against, and its records go
to the leading group.

### Done criteria

- [x] `scope.entry.added` and `asset.imported` are in `LIVE_ITEM_KINDS` with doc comments in the
      register of their neighbours.
- [x] A tool call and its result render as one folded row, with the receipt text.
- [x] A no-op `add_scope_entry` produces a row that says so; a test covers the pairing across a
      no-op.
- [x] The record-to-message question has a written answer in this document.

---

## S6 — History replay

### What it is

`AgentHarness.messages` → the five answers `ImporterHistory.source` already declares
(`loading | none | harness | pending | forgotten`) → `RoundProse`. Reopening an old session, and
the tombstone.

### S6.1 — `GET .../importer-sessions/:importId/messages`

Oldest first and all of them, which is what the seam now promises after the `openCodeClient`
fix (`order: "asc"`, paged). Reduced to the `{ role, text }` shape the goal replay already
answers with, so `ImporterChat.svelte` needs no second renderer.

### S6.2 — `forgotten` is a real state on both drivers, for different reasons

Claude Code deletes transcripts after 30 days; OpenCode's retention is its own. A session whose
messages are gone is not an error — it is a session with durable entries and no prose, and D6's
tombstone is the correct rendering of that. The entries are still on the Assets list, which is
what makes losing the prose acceptable (DECISIONS §8: the conversation history is the harness's
and we do not keep a copy).

### S6.3 — The replay and the live feed must not double up

The goal chat solves this with a narration floor the caller owns; `importerChat.ts` already takes
replayed turns first and live ones after, and expects the caller to hold the floor. S6 supplies it.

### S6.4 — Continuing a session this process no longer holds, and the two checks it needs

`AgentHarness.createSession` takes a `resume`, and the spine passes one or the other — never
both, because the Claude Agent SDK documents `sessionId` and `resume` as mutually exclusive
and refuses a `sessionId` that already has turns ("already in use"). On Claude Code a resume is
a fresh `query({ options: { resume: id } })`; on OpenCode `createSession` does nothing at all
and the ordinary prompt continues the row.

**The `resume_return` dialog cannot stall us, and that is checkable rather than hopeful.** The
SDK emits a `request_user_dialog` only for a `dialog_kind` the client declared in
`supportedDialogKinds`, and its own doc says "omitting the option entirely means no dialogs are
emitted, even with `onUserDialog` wired". We pass neither, so a dialog-gated flow degrades to
its no-dialog behaviour. If either option is ever added, this caveat comes back.

**Whether a session can be continued is a seam question, not an assumption**:
`AgentHarness.sessionContinuation` answers `resumable` with the directory the harness resolves
the session in, or `unresumable` with a reason. Claude Code answers it from
`getSessionInfo` — no info is a swept transcript, info with no `firstPrompt` is the
metadata-only transcript that can be neither resumed nor recreated, and info with one is
resumable in its `cwd`. OpenCode answers it from `session.get`, reading `location.directory`
and deliberately **not** `outcome`: that field is the one the recorded OpenCode recovery defect
turns on, and nothing added in S6 reads it.

**The directory is checked, and the reason is authority rather than resume.** Both drivers
resolve a conversation through the directory it was created in, so a swept directory is
OpenCode's `LocationNotFoundError` — which `ensureImportDirectory` fixes by recreating it. But
the pre-execution policy gate lives _in_ that directory, so a resume into a directory this
server did not gate is an agent whose tool calls nothing is consulting. The path the harness
reports is therefore required to be one of **this target's own import directories**, rebuilt
from the id in its last segment through `FleetPaths.importDirectory` and compared; anything
else, including a harness that reports no directory, is a fresh session. That also means the
resumed session is gated and run in the **original** import's directory, not the successor's.

### Done criteria

- [x] The route exists and answers the reduced shape, oldest first, with a `truncated` flag.
- [x] All five `source` values are reachable and each renders its own sentence; a test covers
      `forgotten`.
- [x] A session reopened after a close shows its history and accepts a new message. _Verified
      against Claude Code live, and in tests for both paths; OpenCode's free tier and the z.ai
      plan were exhausted, so the OpenCode driver's half is tests only._
- [x] A session from a dead process shows its history and offers either a continuation or a
      _new_ session with a sentence saying which and why, never a composer that will fail.
      `ImporterConversationView.continuation` is the field, and `ScopeImporter.send` acts on
      the same function that answers it, so the promise and the behaviour cannot drift.
- [x] No message appears twice across the replay/live boundary. Two mechanisms, because there
      are two kinds of duplicate: narration is dropped at or below `historyFloor`, the activity
      publish order taken before the read; and the replay is asked for **once**, when a session
      is opened and before anything is typed into it, so this tab's own `turn.operator` rows
      cannot collide with the `user` entries the harness holds for the same sentences.

---

---

## S7 — Continuation after a restart

Decided by the operator on 2 Nov 2026, after the research in S2.5. **All three agent surfaces
get it**: the importer, the goal conversation and the worker attempt.

### S7.1 — It is a new turn, not a resurrection

T3 Code's threads appear to survive a reboot and carry on. They do not, and the mechanism is
worth copying exactly because its honesty is what makes it safe: on boot, every run left
non-terminal is **terminalized first**, with a reason naming the restart, and pending
permission requests are marked not-resumable. Only then is a fresh turn started, carrying a
synthetic operator message and a note listing what the restart cancelled. The agent reads its
own history and decides what to redo.

Nothing half-finished is ever presented as still running. That is the property to preserve.

### S7.2 — The trigger is a lost process, not a reboot

Any loss of the process that owned the work: a crash, a `SIGKILL`, an OOM, a deploy, an
operator restarting the server. The condition is "a run is non-terminal and the process that
owned it is gone", which `recovery/` already establishes for attempts.

### S7.3 — Two shapes, because an attempt is not a conversation

**The importer and the goal conversation resume the session.** A fresh
`query({ resume: <id> })` on Claude Code, an ordinary prompt on OpenCode, then the synthetic
continue message. The conversation is the unit, it keeps its identity, and the agent keeps its
own context from the harness's copy.

**A worker attempt does not.** The operator's decision: **end the interrupted attempt, open a
new one, and seed the new one with a summary of the dead attempt's transcript.** The summary is
for attempt workers only — not for the importer, not for the goal agent, both of which get
their real history back by resuming.

That split is the one that keeps `agentHarness.ts`'s existing rule intact rather than breaking
it: _carrying work on after an interruption means a new attempt identity_. A resumed attempt
would have made the settlement record lie about what a given attempt did. A new attempt seeded
with a summary says exactly what happened. It is also the shape T3 falls back to when a resume
fails — a fresh session plus a generated thread summary — so it is a travelled path, not an
invention.

Consequence worth stating: the summary is generated from the harness's own `messages()` read at
continuation time, which both drivers answer for a session this process no longer holds. We
removed the transcript writer at settlement (DECISIONS §8) and this does not bring it back.

### S7.4 — Open questions this slice must answer

- **How the summary is made.** A model call costs money and can fail on the recovery path, which
  is the worst place for a new failure mode; a mechanical reduction is free and worse. Decide,
  and make the failure non-fatal either way — a continuation with no summary is better than no
  continuation.
- **The bound.** T3 caps at three chained continuations in a five-minute window and refuses to
  continue at all when its settings cannot be decoded ("never resume threads on a guess").
  Without a bound, a crash loop becomes an auto-prompt loop that spends real money. Take the cap.
- **Where the dispatcher lives.** The transactional outbox (migration `0013`) is built and has
  no dispatcher. This is what it is for.
- **Whether the operator can turn it off**, per target or globally. T3 makes it a project
  setting defaulting on.
- ~~**Whether `serve --stdio` attaches OpenCode's own `resumeSuspendedSessions` sweep.**~~
  Settled: it does not. See "OpenCode sessions survive a restart" under Known defects.

### S7.5 — The first half, shipped: terminalize-first actually terminalizes

Done on 2 Nov 2026, as the half S7's continuation has to stand on. **No continuation was
built**: no synthetic turn, no dispatcher, no cap.

The property S7.1 asks for — nothing half-finished is ever presented as still running — was
not true, because the sweep could not tell a restart from a live turn. Both drivers now
answer "is a turn in flight" (`SessionStatus.activity`) separately from "how did the last
turn end", `harnessStatus.ts` has a fourth answer of its own (`abandoned`) for a session
that exists with nothing running it, and both the attempt and round vocabularies map that to
`uncertain` — which moves the row, bumps the fence and revokes the credential. Reproduced
live against a real restart mid-turn and covered by a real-SQLite sweep test. The full
reasoning, the reproduction and the `serve --stdio` answer are under Known defects.

Two things the continuation half inherits from it:

- **`abandoned` is not `missing`.** The conversation is still there — the live probe read its
  messages back and `sessionContinuation` answered `resumable` — which is exactly what the
  importer and goal paths will resume. Keeping the two answers apart is what makes a
  continuation decidable from a recovery record.
- **`uncertain` is still swept.** It is an open question the sweep re-asks, so a later
  definite answer can refine it. A continuation must therefore key off the _attempt_ being
  non-running, not off the row having been read once.

### S7.6 — The second half, shipped: the turn that gets dispatched afterwards

Done on 2 Nov 2026, on top of S7.5. The four open questions, each answered with the reason
rather than a preference, and then the two things the live demonstration found.

**How the summary is made: mechanically, from the harness, non-fatally.** A model call is
wrong here for three reasons that compound — it spends money on the one path that runs when
something has already gone wrong, possibly in a loop; it needs a harness, a model, a
credential, a timeout and a cap of its own, which is the machinery this slice exists not to
need twice; and it would **paraphrase evidence**, where a paraphrase that drops the one fact
that mattered is indistinguishable to the reader from a transcript that never held it. So
`summariseTranscript` counts the messages, quotes the dead attempt's last words bounded at
1 200 characters with the cut marked, and carries the first error recorded against the
session. It is worse prose than a model would write, which S7.4 predicted; what makes the
trade sound is that the summary is **advisory and is not the record** — what the interrupted
attempt established is in its observations, and the block says so in as many words.
`readTranscriptSummary` answers `undefined` for every failure, and the block then says the
transcript could not be read rather than going quiet.

**The bound: three per chain in five minutes, counted off the queue.** T3 Code's number,
taken as instructed. The chain is the thing that survives being continued, and it differs by
surface: an intent for a worker (the attempt id changes by design, so counting attempts
would never reach the cap), the goal id for a goal, and — honestly — the **target** for an
importer conversation, because an import id names one authority period and the harness
session id changes when a resume fails, so there is nothing else that persists. Two importer
conversations on one target therefore share one cap; the thing being bounded is unattended
spending on one engagement, so it fails in the safe direction.

**Where the dispatcher lives: on the `0013` outbox, in two passes.** The sweep terminalizes
and commits; `enqueueContinuations` writes an `agent.continuation.requested` event and an
`agent.continue` row; `dispatchContinuations` sends the turns. The split is what makes
S7.1's ordering structural rather than a matter of statement order — the second pass takes
the sweep's own conclusions as its argument, so it cannot be called about an attempt nothing
terminalized, and `openReplacementAttempt` refuses a `running` predecessor as the durable
backstop. `agent.continue` is `reconcile_first` and that policy is implemented rather than
declared: a row left `in_flight` by a dead dispatcher is **failed, never re-sent**, because
whether the turn arrived is genuinely unknown and the next sweep re-asks the harness instead.

**The switch: on by default, global and per target, in `control.sqlite`'s `settings`.**
`CONTINUATION=0|1` stores it, as `BIT_PASSWORD` stores the browser password. The value is
decoded against the closed pair `on`/`off`, so `"true"`, `"1"`, `"yes"` and a typo are all
refusals — and so is a setting that could not be read at all, which is the last done
criterion: a server that cannot tell what it was told does not prompt a model.
`CONTINUE_ON_START=0` skips the pass for one boot without storing anything.

Nothing added here reads `report.narrated`. The continuation decision is taken from
`HarnessSessionStatus.of` — rank 1 — and the `settlement.ts` defect S7a recorded one rank
down is neither touched nor relied on.

#### The live demonstration

A real import conversation on `zai-coding-plan/glm-5.3-flash`, a graceful restart **mid
turn**, and the continuation dispatched and answered. The whole cycle, from the boot log of
the second process:

```
startup reconciliation: no attempt or planner round was left unsettled across 1 target(s)
  acme: importer conversation imp_1a19d4afb52…  session=ses_e62b504adffe…  continuation=queued as out_000001
        the harness knows this session, is running no turn on it and recorded no outcome, so its last
        turn was interrupted by the loss of the process that owned it — …
  acme: out_000001  importer conversation imp_1a19d4afb52…  outcome=succeeded
        import imp_1a19d4bdd29… (resumed) on session ses_e62b504adffe…
startup continuation: 1 queued, 1 dispatched, 0 not sent
```

The durable trace behind those two lines, read out of the file: one `outbox` row
(`agent.continue`, `reconcile_first`, `succeeded`, `attempts: 1`) whose `caused_by_event_id`
is the `agent.continuation.requested` event, and two `import_sessions` rows on **one**
`harness_session_id` — the second with no ending, which is the new authority period.

What the agent did with it is the part worth quoting, because it is the property S7.1 is
about. Its interrupted reply was cut off at `1. **Does`; after the continuation it answered:

> Scope state checked: **0 entries** — nothing was recorded before the restart, which
> matches where we were … the cut-off turn was mid-way through this written answer, not
> mid-recording. Carrying on from the beginning, since only the first heading of item 1 had
> appeared.

It read `read_scope` before writing, as the synthetic message asks, and it knew what had and
had not happened. The operator's switch was then exercised on the same database: with
`CONTINUATION=0` the boot logged `startup continuation: acme — continuation is switched off
by the setting 'continuation'` and queued nothing at all, and with `CONTINUATION=1` the
next boot read the setting back and carried on.

`spike/continuationSummaryProbe.ts` is the summary half against the same real transcript, for
a session the probe's own process never opened: ten messages, four of them the agent's, the
last reply quoted and cut at the cap, and OpenCode's own `Step interrupted` carried as the
error — plus the `undefined` path, where the block says the transcript could not be read.

**The worker handoff was not demonstrated live**, and the reason is the API rather than the
code: nothing creates an intent over HTTP (the planner and the goal agent do), so a live
worker continuation needs a planner round first. It is covered against real SQLite instead —
`run/supervisor.test.ts` asserts the new identity, the `replaces_attempt_id` link, the
untouched predecessor, the claim moving to the replacement, the summary above the question
and the question still last, plus both refusals — and `recovery/continuationDispatcher.test.ts`
drives sweep → queue → dispatch over a real file.

#### What the demonstration found, and both are fixed as of 2 Nov 2026

Recorded here as found; what shipped for each is under Known defects.

**1. On Claude Code nothing was continued after a restart.** `claudeCodeClient.sessionStatus`
_failed_ for any session this process does not hold — the SDK's live query dies with the
process that spawned it and there is no re-attach — so `harnessStatus.ts` answered `missing`
or `unreachable`, and both are refusals. The conversation is still there (
`sessionContinuation` answers `resumable` off the transcript, which is what S6 shipped), so
what was missing was only the _liveness_ half.

**Fixed as suggested**: a transcript this process holds now answers
`{ activity: "idle", outcome: undefined }` — `abandoned`, which is `uncertain` with the
fence bumped, the same disposition the refusal reached but for a stated reason rather than
an unanswered question. An id the session store has never heard of still fails with the
not-found tag, so `missing` stays apart from `abandoned`: the second asserts the
conversation is still there and nothing may claim that without having seen the transcript. A
read that throws is still `unreachable`. The comment that argued for failing both branches
was correct before `activity` existed and is rewritten rather than left to contradict the
code.

**2. OpenCode's stale `idle_outcome` means a conversation past its first completed turn is
not continued either.** Found by running the demonstration a second time on the same
session. `Execution.Started` updates `time_busy` and **never clears `idle_outcome`**, which
S7a's own notes record; its fix was to drop the outcome while `activity` is `running`, and
after a restart nothing is running — so turn one's `succeeded` is believed about turn two.
The row, read live after a restart that interrupted a second turn:

```
time_idle    1793640432141     <- turn one went idle here
time_busy    1793640472326     <- turn two started here, after it
idle_outcome succeeded         <- turn one's, never cleared
```

`sessionStatus` therefore answered `succeeded`, `continuationTrigger` said "the harness
stated how this session's last turn ended", and the interrupted second turn was left alone.
It failed in the safe direction — under-continuing rather than prompting a model about work
that may have finished — but it narrowed S7 to conversations interrupted on their **first**
turn, which is not what this slice assumed.

**Fixed by the first of the two candidates, with the warning on it honoured rather than
overridden**: a recorded outcome is suppressed when `time.busy > time.idle`. S7a was right
that this cannot be an unknown-field read — the pinned schema omits `busy` and Effect Schema
strips what it does not declare, so such a read would have compiled and done nothing — so
the two timestamps are decoded through a schema that declares them, over the same route and
transport, and only when an outcome is recorded and nothing is running. The seam was _not_
widened to say which turn an outcome belongs to: the driver that knows answers the question
itself, and `SessionStatus` keeps its two members. Full reasoning, the rejected
alternatives and the failure direction are under Known defects.

### Done criteria

- [x] On boot, every non-terminal run is terminalized with a reason naming the restart,
      **before** anything is continued. The reason is the harness's own sentence on the
      `attempt_recoveries` row (and in the `plan.round.settled` payload for a round),
      alongside `observed: "abandoned"`. _Pending permission requests do not apply: bit's
      policy gate decides allow/deny synchronously and holds no pending request to mark._
      The ordering is now asserted where it can be wrong: the dispatcher's test reads the
      attempt row **at the moment the continuation is handed over** and requires it to have
      left `running`.
- [x] The importer and the goal conversation continue by resuming their session; a test covers
      each. One resume and not two: S6's decision was extracted to
      `harness/sessionReopen.ts`, the goal path asks it too — with the same directory check,
      because the gate lives in the directory a session runs in — and the continuation goes
      through each surface's ordinary `send`.
- [x] A worker attempt continues by ending the old attempt and opening a new one; the new
      attempt's prompt carries a summary of the old one's transcript; a test covers the
      end-to-new handoff. `RunSupervisor.continueAttempt`, through
      `openReplacementAttempt`, which refuses a predecessor that is still `running`.
- [x] The summary is read from the harness, not from a transcript we persist, and a failure to
      produce it does not stop the continuation. Verified live against a real transcript and
      against both failure paths; the transcript writer §8 removed is not reinstated.
- [x] A chained-continuation cap exists and is tested against a crash loop: four boots inside
      the window, three dispatched and the fourth `cancelled` with the cap in its sentence.
- [x] The dispatcher rides the `0013` outbox, and is the first thing that moves a row off
      `pending`: lease, `attempts`, `status` and `last_error` all carry their stated meaning.
- [x] Nothing continues on a guess: an unreadable setting means no continuation — and so does
      an unreadable queued payload, an instance this server does not configure, and a harness
      that could not be asked.

---

## S8 — One list of every agent session

The last slice, and the one that pays the spine off: if four surfaces hold long-running
sessions, an operator needs one place that answers "what is running right now".

A tab **Agent sessions** in the rail, in the **Operations** group beside Workers, Blockers and
Event log (`apps/web/src/lib/mock.ts`, `navGroups`; it needs an entry in `navGlyphs` too).

### S8.1 — Nothing fancy, and that is the specification

A basic list. One row per session: which kind it is, what it is about, the harness and model it
runs on, when it started, which of **three** states it is in, and whatever tally that kind
already derives.

The three states are not "live or ended" with a fallback. **Live**: this server holds the
session right now. **Not running** (`dormant` on the wire): this server does not hold it and
nothing recorded its authority ending for good — what every goal conversation and unended
importer session reads after a restart, and what an importer session a shutdown closed reads
with its reason beside it; a message reopens it. **Ended**: the operator ended it, its tools
refuse every write, and a message does not reopen it (a worker attempt in a final status reads
the same). "Not running" is a fact about this server's memory and "Ended" about the session's
authority, and the composer's disabled states (S3) already turn on that difference, so the list
must not collapse them. No grouping, no filters, no detail pane. The screens that show a session _properly_ are
the surfaces' own, and this one's job is to get you there.

### S8.2 — Read-time union, not a fourth table

The three indexes stay where they are and the route unions them.

A shared `agent_sessions` table is the obvious alternative and is wrong here: each index row is
written inside its own surface's transaction — a goal session with the goal, an import session
with the import — and one table would make a single write path the owner of three surfaces'
invariants. The subjects differ too (`goal_id`, `import_id`, an attempt's identity), so a merged
table means a nullable triple and a check constraint standing in for a type.

The list is a _read_ concern. Union at read, behind one route, and if a fourth table ever earns
itself the route's shape does not change.

Per target, not global: the rail is target-scoped, so the list is the sessions of the target you
are in.

### S8.3 — Clicking a row opens that surface's chat, and that part waits

Clicking an importer row opens the importer's chat on that session. Clicking a goal row opens
the goal conversation. That is the whole interaction.

**It cannot be built properly yet, because the app has no URL routing.** "Open the importer at
this session" is a deep link, and today navigation is in-memory state. So:

- Build the list and the route now.
- Wire the click to whatever in-memory navigation exists, if that is honest; otherwise leave the
  row inert.
- **Leave a comment in the list component** naming this: that the destination is a deep link,
  that it waits on real URL routing, and what it will look like when that lands. A comment the
  next reader finds is the deliverable here — not a half-built router.

### Done criteria

- [ ] `Agent sessions` appears in the rail under Operations, with a glyph.
- [ ] One route returns the target's sessions across every kind that has an index, as a
      read-time union; a test covers a target with sessions of more than one kind.
- [ ] The list renders kind, subject, harness and model, start time, live/ended state, and the
      per-kind tally where one exists.
- [ ] A target with no sessions says so rather than rendering an empty frame.
- [ ] A session whose harness is no longer configured is marked, not hidden — S1 already
      established `strandedOn` for this.
- [ ] The component carries a comment explaining that row-click deep linking waits on URL
      routing, and what it will become.
- [ ] No URL routing is invented for this slice.

## Known defects, found while building this and not fixed here

### "Three tools" is true of writing and false of the session

**Observed live during S5, on Claude Code.** Told to read a program page, the importer ran
`Bash` (a `curl`), and also had `Agent`, `WebFetch` and `ToolSearch` available to it.

The three MCP tools — `add_scope_entry`, `record_imported_asset`, `read_scope` — really are the
only tools that can **write** anything, and that part is structural: the endpoint selects the
toolkit and `authMiddlewareFor` refuses a grant whose tag is not the role it serves. But the
session is an ordinary harness session, so it also holds whatever that harness gives every
session, shell included.

**What held this up until now** is the gated directory, and `fleet.ts`'s comment is explicit
that this is the design: the importer "fetches a page and calls three tools — and that is
exactly why it gets its own gated one", because the policy hook lives in the directory a session
runs in. So the control was always the gate, never the tool list.

**What was wrong is what we said.** The operator-facing note claimed "its rules and its three
tools", and `scopeImporter.test.ts`'s comment asserts containment is structural because there
are "three tools and no others". On Claude Code that is not true, and the note has been
corrected to say what is: three tools that write, plus whatever the harness gives it for
reading, inside a gated directory.

**Ruled against narrowing the tool set — 2 Nov 2026, the operator's decision.**

The obvious fix was `allowedTools` on the importer's `createSession`, leaving it the three MCP
tools plus a named read path. It is not being taken, and the reason generalises past the
examples: "restrict it to `WebFetch`" encodes an assumption that **scope lives on web pages**. A
private invitation in a Markdown file, a WAF-protected page only a real browser can reach, a
scope table shipped as a CSV, a short shell script that assembles one — each breaks it, and each
restriction has to be guessed in advance. Every guess narrows what an importer is for.

**The containment was never the tool list**, and `fleet.ts` says so in the original: the importer
"fetches a page and calls three tools — and that is exactly why it gets its own gated one". Four
things carry it instead:

1. **The gated directory.** The policy hook lives in the directory a session runs in and decides
   every call, per call. A session with no directory of its own is a session whose calls are
   audited somewhere else or not at all.
2. **The write surface.** Three MCP tools, and that part _is_ structural: the endpoint selects
   the toolkit and `authMiddlewareFor` refuses a grant whose tag is not the role it serves. It is
   a property of the registration, not a filter.
3. **The citable-pages rule** (S3): provenance can only name a page the operator's own message was
   about, because any provenance the agent chooses is forgeable.
4. **The operator's review** of every imported entry, which D13 already makes the only control on
   an imported scope.

**What this hands to the policy, and should be decided separately:** with the tool list open, the
gate is carrying the containment alone. In the development configuration that gate **records and
permits**, so today the per-call control is nominal and only the audit is real. Whatever policy
ships is what makes this containment true.

### OpenCode sessions survive a restart — fixed in S7's first half

**Found during S2's review, confirmed against OpenCode's source during S3's, surfaced from
the UI by S8, and reproduced live and fixed on 2 Nov 2026.** Kept here rather than deleted
because the reasoning is what the continuation half of S7 rests on.

`openCodeClient.ts`'s `sessionStatus` read `session.outcome`, which OpenCode fills from
`session_v2.idle_outcome` — written only on a terminal execution event. Two paths therefore
left a session that exists with no outcome after a restart:

- an unclean death, where no terminal event is ever written; and
- a **graceful** shutdown, where `projectIdle` returns early for an
  `Execution.Interrupted` whose `reason` is `"shutdown"`, writing neither `idle_outcome`
  nor `time_idle`. `coordinator.interrupt`'s reason defaults to `"shutdown"`
  (`core/src/session/execution.ts`, `terminal`'s `reason ?? "shutdown"`), so a server
  tearing its own executions down records nothing — deliberately, to support OpenCode's own
  restart continuity. An interrupt through the HTTP API is tagged `"user"` and does record.

`harnessStatus.ts` mapped "no outcome" to `running`, and reconciliation then recorded
`still_running`: the attempt row stayed `running`, the fence was not bumped, and a round was
left alone — so `openRound` refused every later round on that goal for ever. S8 put that row
on a screen, where a stale `running` attempt read **Live**
(`http/agentSessions.ts`: `attempt.status === "running" ? "live" : "ended"`).

**The fix is a second question, not a cleverer reading of the first.** `SessionStatus` now
carries a required `activity: "running" | "idle"` beside the optional `outcome`, and a
caller may believe the outcome only while `activity` is `idle`. On OpenCode it comes from
`GET /api/session/active` — _"foreground Session drains currently owned by this OpenCode
process; sessions absent from the result are inactive"_, backed by `SessionExecution.active`
— which is the server's own answer rather than an inference off `time_busy`/`time_idle`.
The active set is read **before** the session row, so a turn that terminalises between the
two reads is reported as still running rather than as abandoned: erring towards "ask again"
is recoverable, erring towards "abandoned" fences a live attempt. On Claude Code it comes
from the pump's `accepted`/`completed` pair, which `waitForIdle` already settles on.
`harnessStatus.ts` grew a fourth answer of its own, `abandoned` — the session is there,
nothing is running it, nothing ever recorded an outcome — which maps to `uncertain` for both
attempts and rounds. It is deliberately not `interrupted`: that is a terminal answer a
harness states, and nothing stated it.

**The smaller defect alongside it is fixed by the same field.** `Execution.Started` updates
`time_busy` and never clears `idle_outcome`, so a multi-turn OpenCode session mid-turn-two
reported turn one's outcome; Claude Code's pump overwrites `record.outcome` on each `result`
and had the identical problem from the other side. Both drivers now drop the outcome while a
turn is in flight, and `harnessStatus.ts` ignores one reported beside `activity: "running"`
as well, so a third harness that forgets cannot answer about the wrong turn through that
seam. It had not bitten because nothing read `sessionStatus` for importer or goal sessions
— S6 shipped without reading it, deliberately, and added `AgentHarness.sessionContinuation`
beside it instead — but worker attempts can be steered, so it was reachable.

#### The live reproduction

`spike/restartStatusProbe.ts`, run on 2 Nov 2026 against `opencode v2.2.5` and
`zai-coding-plan/glm-5.3-flash`. One session, one real turn, server A closed gracefully
**mid-turn**, server B spawned over the same database:

```
status while live (A)   {"activity":"running", ...}
server A closed         gracefully, mid-turn
GET /api/session/:id    {"data":{... "time":{"created":…,"updated":…,"busy":1793627661384} …}}
GET /api/session/active {"data":{}}
sessionStatus           {"activity":"idle", ...}            # no outcome field at all
before this slice       running    -> attempt stays 'running', fence unmoved, still_running
after this slice        abandoned  -> uncertain, fence bumped, credential revoked
sessionContinuation     resumable
messages still readable 2
```

And the same abandoned session, swept end to end through `spike/recoveryDemo.ts` — the
real startup sweep over a real database with a freshly spawned server — before the fix and
after it:

```
before   harness=running     status=running->running     disposition=still_running  fence=0->0
after    harness=abandoned   status=running->uncertain   disposition=uncertain      fence=0->1
```

The row is the projector's signature exactly: `time.busy` set, `time.idle` **absent**, and
no `outcome` key. The same session reported `activity: "running"` while its turn was in
flight, which is the distinction that did not exist before. Note also that the live server
exposes `time.busy` while the pinned `@opencode/schema@2.1.0` does not — another reason not
to build the answer on those timestamps.

#### `serve --stdio` does not attach OpenCode's own sweep — settled

The open question S7 was told to settle before building on this. **It does not attach it**,
and the gate is a `lifecycle`, not the mode:

- `server/src/process.ts` calls `installRestartContinuity` — the one `forkScoped` of
  `resumeSuspendedSessions` — inside `if (lifecycle)`.
- `cli/src/server-process.ts` passes a `lifecycle` only when `serviceOptions !== undefined`,
  and `serviceOptions` is read only for `options.mode === "service"`. All three modes
  (`default`, `service`, `stdio`) otherwise share one `start`.
- `server/src/fetch.ts:49` does fork it unconditionally, but that is `ServerFetch.make`, the
  entry for embedders that hand requests in (workerd, Deno, `Bun.serve`, a test harness).
  The CLI's `serve` never goes through it.

We spawn `serve --stdio`, so OpenCode is **not** resuming our worker turns, and the
auto-continuation S7 rejects for workers is not already happening behind us. The live probe
agrees: server B's `/api/session/active` was `{}` with an unfinished turn sitting in the
database.

The corollary matters for the fix: because nothing resumes, "absent from `active`" really
does mean "no turn of this session is running", and that is why the active set is a sound
basis for the answer. If an upgrade ever attached that sweep under `--stdio`, `active` would
start reporting our abandoned sessions as running again — which would be _honest_ (something
would indeed be running them) and would make the credential problem the real one to solve.

#### `narrated` had the same staleness one rank down — fixed on 2 Nov 2026

`run/settlement.ts` ranks the harness's answer first and the **narration's** terminal event
second. Both supervisors keep `narrated` as the last terminal `session.execution.*` the
stream carried, and that is per-_stream_, not per-turn — so a round whose first turn
terminalised and was then steered held turn one's event in `narrated` while turn two ran.
Suppressing the stale outcome at rank 1 narrowed the window rather than closing it: when
narration was present it carried the same stale value.

**An accepted steer now clears `report.narrated`**, in `plan/planSupervisor.ts`, inside the
same permit the settlement competes for — so it cannot race the finalizer: either the steer
clears it and the settlement that follows reads the new turn, or the settlement had the
permit, `settled` is already true and nothing was delivered to clear for. The `report` is
held on the `steerable` entry for that reason, which is also the honest statement of who
knows: a steer is the only thing outside the round's own fiber that starts a turn on its
session.

**After acceptance and not before**, and that order is pinned by its own test. A refused
steer started no new turn, so turn one's event is still the last turn's and still the right
thing to settle from; clearing above the prompt loses it and the test fails. The cost of
that order is a window between the harness taking the message and the clear, where a turn
terminalising inside it loses its rank-2 reading and settles from `sessionStatus` instead —
a lost corroborating read, which is not the same kind of error as asserting the wrong turn's
outcome.

**`run/supervisor.ts` has nothing to clear**, which is the one place the recorded fix
direction ("in both supervisors") turned out not to apply. Nothing steers a worker attempt:
`RunSupervisor` offers `start`, `continueAttempt`, `stop` and `running`, no route or tool
reaches a running attempt's session with a message, and `continueAttempt` opens a _new_
attempt with a new session and a new report — which is `agentHarness.ts`'s rule that
carrying work on after an interruption means a new attempt identity. It is written down on
that file's `report` declaration rather than left as an apparent omission, with what the
day a steer reaches an attempt would have to do.

#### The half of the stale outcome the `activity` field did not close — fixed on 2 Nov 2026

**Found by running S7's own live demonstration twice**, recorded in full under S7.6. The
`activity` fix drops a recorded outcome while a turn is in flight; after a restart nothing
is in flight, so a multi-turn session reported **turn one's** outcome about turn two —
`Execution.Started` updates `time_busy` and never clears `idle_outcome`. Such a session read
`succeeded`, so nothing looked half-finished, and the interrupted turn was not carried on.
It failed in the safe direction and it narrowed S7 to conversations interrupted on their
**first** turn.

**The answer is `time.busy` against `time.idle`, and it is the server's own statement rather
than an inference.** Re-verified against OpenCode's source rather than taken from the note
above: `projectIdle` writes `time_idle` and `idle_outcome` in one `set`, and
`Execution.Started` writes `time_busy` and clears neither
(`core/src/session/projector.ts`). The current schema documents the consequence in as many
words — _"Start of the most recent execution. While it runs, `idle` still holds the previous
execution's end."_ So `idle >= busy` means the most recent execution recorded its own
terminal and the outcome is that execution's; `busy > idle` means it recorded nothing and
any outcome on the row is an **earlier** turn's. `openCodeClient.ts`'s `outcomeIsLastTurns`
is that comparison, tested on its own.

**Two candidates were rejected, each for a reason worth keeping.** `time.updated` against
`time.idle` would need no new read at all — both fields are in the pinned schema — and it is
wrong: the projector sets `time_updated` on a title change (line 677), and OpenCode generates
titles asynchronously _after_ a turn, so a settled session would read as stale and the
continuation would prompt a model about finished work. That is the unsafe direction. Reading
the last message's `time.completed`, the way OpenCode's own `recoverSubagent` does, has the
same flaw from a different side: a turn that genuinely _failed_ may leave an assistant
message with no completion, and `failed` is a common outcome.

**S7a's warning about those timestamps held, and shaped the implementation rather than
blocking it.** The pinned `@opencode/schema@2.1.0` does not declare `time.busy` even though
the live server sends it, and Effect Schema strips excess properties — confirmed by decoding
`Session.Info` against a body carrying `busy`, which comes back without it. So an
unknown-field read off `api.session.get`'s answer would have compiled, run, and silently
done nothing. The timestamps are read over the same route and the same authenticated
transport through a schema that declares the one missing field; `outcome`, `cost` and
`tokens` still come from the generated client's published decode, and the read can be
deleted the day a pinned upgrade carries `busy`.

Two properties it is built around, both tested:

- **Asked only when it can change the answer.** No outcome recorded, or a turn in flight,
  and nothing extra is read — so a session that never recorded anything still costs two
  requests, and nothing polls `sessionStatus` (only settlement and the recovery sweep ask).
- **Every failure believes the outcome.** A transport failure, a non-2xx, an undecodable
  body: each reverts to the pre-fix behaviour, which under-continues. Treating an unreadable
  timestamp as evidence of staleness would let one flaky GET turn a settled attempt into
  `uncertain`, bump its fence and revoke its credential. The read has no error channel and
  logs a warning, so a build where it silently reverted is visible.

The `active`-before-`get` order is untouched, and the normal settle path does not move: the
terminal that wrote the outcome advanced `time_idle` past `time_busy` in the same
transition, so a turn that completed normally reads as the current one. The existing
"an outcome on an idle session is reported" test fails if the comparison is inverted, which
is the guard that says so.

One edge, stated because it is a real inequality: `time_idle` is written as
`max(event.created, time_idle + 1)` so every terminal advances the column even inside one
millisecond. A turn that _started_ in the same millisecond its predecessor terminalised
therefore reads `idle >= busy` and its predecessor's outcome is believed. The window is a
millisecond or two and it errs towards under-continuing. The live run below left 23 ms
between the two, which is the ordinary distance.

##### The live reproduction, on a second turn

`spike/secondTurnStatusProbe.ts`, run on 2 Nov 2026 against `opencode v2.2.5` and
`zai-coding-plan/glm-5.3-flash`. `restartStatusProbe.ts` could not show this: it interrupts
a **first** turn, so the row it leaves has no `idle_outcome` at all. This one sends a turn
and lets it finish, sends a second, and closes the server's scope while the second is in
flight — then asks the same session through four layers, and prints what each one _would_
have said before the fix, computed from the same raw row:

```
status after turn one      {"activity":"idle","outcome":"succeeded", ...}
turn two                   prompted
status during turn two     {"activity":"running", ...}          # no outcome: S7a's half
server A closed            gracefully, mid turn two

-- the row server B holds, raw --
time.idle                  1793646033881
time.busy                  1793646033904      <- 23 ms later: turn two started
outcome                    succeeded          <- turn one's, never cleared
GET /api/session/active    {"data":{}}

-- what sessionStatus answers --
sessionStatus              {"activity":"idle", ...}             # no outcome field at all

-- what recovery concludes --
observed                   abandoned
trigger                    owed

-- and what each said before the fix --
sessionStatus              {"activity":"idle","outcome":"succeeded"}
observed                   succeeded
trigger                    none

-- and the conversation itself --
sessionContinuation        resumable
messages readable          6
```

`trigger` moving from `none` to `owed` is the whole claim: that is the decision S7b takes,
and it is the one that had to move for the feature to widen past first-turn interruptions.
The session is resumable and its six messages read back, so there is a conversation for the
continuation to carry on.

##### And Claude Code's half, live

`spike/claudeAbandonedProbe.ts`, run the same day against `claude-sonnet-5`. No restart is
needed on that driver and the probe says why: the live `Query` handles live in a `Map` built
with the harness layer, so a _second_ harness layer in the same process holds none of the
first one's sessions while the CLI's transcript stays on disk — the same state a restart
leaves, reached without one.

```
status while held (A)      {"activity":"idle","outcome":"succeeded","cost":0.1233206, ...}
harness A closed           its query map is gone; the transcript is not

sessionStatus              {"activity":"idle"}
observed                   abandoned
detail                     session 60237c52-… exists, has no turn in flight, and has never
                           recorded a terminal outcome; the process that started its last
                           turn is gone, so no outcome is coming and none can be inferred
trigger                    owed

-- an id nobody has, for contrast --
observed                   missing

sessionContinuation        resumable
messages readable          2
```

The contrast line is the distinction the fix had to keep: a session with a transcript is
`abandoned`, an id nobody has is `missing`, and only the first asserts the conversation is
still there. The held reading above it is the normal path, unmoved — a completed turn
reports its real outcome with its cost and tokens.

##### The end-to-end run: a second-turn interruption continued, A against B

The probes above show the seam. This is the feature: a real importer conversation on
`zai-coding-plan/glm-5.3-flash`, driven over the browser API with a throwaway `HUNT_ROOT`
and `BIT_PASSWORD` at boot, a turn that **completed**, a second turn, a `SIGINT` ten seconds
into it, and a fresh boot over the same database. Run twice on identical sequences — once
with the comparison reverted to `true` and once with it in place — so the difference is one
line of code and not one build apart.

```
BEFORE after turn one   (busy 1793646493549, idle 1793646497642, 'succeeded')
BEFORE during turn two  (busy 1793646518705, idle 1793646497642, 'succeeded')
BEFORE after shutdown   (busy 1793646518705, idle 1793646497642, 'succeeded')
BEFORE boot B           startup continuation: nothing was interrupted by the loss of a
                        process, so nothing was continued

AFTER  after turn one   (busy 1793646585882, idle 1793646592935, 'succeeded')
AFTER  during turn two  (busy 1793646611045, idle 1793646592935, 'succeeded')
AFTER  after shutdown   (busy 1793646611045, idle 1793646592935, 'succeeded')
AFTER  boot B           acme: importer conversation imp_1a19daad7f1… session=ses_e6255280effe…
                          continuation=queued as out_000001  the harness knows this session,
                          is running no turn on it and recorded no outcome, so its last turn
                          was interrupted by the loss of the process that owned it — …
                        acme: out_000001  outcome=succeeded
                          import imp_1a19dab891b… (resumed) on session ses_e6255280effe…
                        startup continuation: 1 queued, 1 dispatched, 0 not sent
```

Both rows are read straight out of `session_v2`, and they are the same shape in both runs:
turn one's terminal advanced `time_idle` past its `time_busy`, turn two's start moved
`time_busy` 18 seconds past that `time_idle`, and the graceful shutdown changed nothing —
`projectIdle` returning early for `reason: "shutdown"`, exactly as S7a's reasoning said. The
only thing that differs is what the boot made of it.

The durable trace of the first run of the same cycle, read out of the file: one `outbox` row
(`agent.continue`, `reconcile_first`, `succeeded`, `attempts: 1`) whose payload carries
`"observed":"abandoned"` and whose `caused_by_event_id` is the
`agent.continuation.requested` event, and two `import_sessions` rows on **one**
`harness_session_id` — the first ended `shutdown`, the second with no ending.

What the agent did with it is the part that matters, and it is a four-message replay rather
than a claim: `one`, then the interrupted counting, then the synthetic continue message,
then —

> read_scope confirms the position: **0 entries recorded**. That's correct — no program
> pages have been given to me yet in this engagement, so there was no scope work in flight
> when the server restarted, and nothing to re-record or duplicate. The only turn that was
> actually cut off was the counting …

It read `read_scope` before writing, as the synthetic message asks, and it told the
interrupted turn from the completed one. The session's row afterwards reads
`idle >= busy` with `succeeded` — the continuation turn settling normally through the same
comparison, which is the normal path exercised on the other side of the fix.

#### One limit, stated

`session.active` reports drains owned by _this_ OpenCode process. The sessions live in one
SQLite file under the user's XDG data directory, so a different `opencode` could in
principle be executing a session of ours and our server would not see it. The answer would
then be `abandoned` → `uncertain`: our authority revoked over work that may continue. That is
the same disposition as an unreachable harness and the right direction to fail in.

## Deferred

- **A concurrent-import guard on one target.** The server does not prevent two imports on one
  target. S2's permit is per import id, which is a different thing. Harmless today — both write
  entries and `ON CONFLICT DO NOTHING` holds — and worth a named decision later.
- **B5's "Move to out of scope instead" CTA** on the delete-asset confirm. Needs an atomic
  server-side effect-change operation, which none of these slices builds.
- **Dead code from the single-turn era**: `ScopeImportPanel`, the unreachable `importerPhase`,
  and `createTarget`'s `programLinks`/`importModel` once the Assets screen owns the import.
  Clean up after S3.
- **`docs/uat-target-scope.md`** covers neither the importer nor create-target. Rewrite after S6.

## Build order

S1 → **S2** → S3 → S4 → S5 → S6 → S7 → S8. S2 before S3 and not alongside it: S3's route is meaningless
against a session that destroys itself, and writing them together means writing S3 twice.
