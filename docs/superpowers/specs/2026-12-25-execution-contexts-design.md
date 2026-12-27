# Execution contexts: services reached through an in-scope asset — design

Date: 2026-12-25. Status: **approved by the operator.**
Written against `develop` at `c2749ecd`.

## Why

An in-scope asset can make a request on an agent's behalf: a server-side request forgery (SSRF), or a path traversal
into the backend behind an endpoint (a secondary context traversal). What answers is not on the scope list, and
often has no address an agent can reach or even name.

bit has no place for that. On the target `bug-forge-25-12-06` (2026-12-25):

- `POST /api/previews` followed the lab's own redirect to a "print room" at `http://127.0.0.1:4310`. Two positives
  proved it, one of them returning another exchange's envelope code. Neither is linked to the print room, which
  stands on the graph as a separate host, "not covered".
- The planner had to ask whether workers may fetch it. The answer came 18 minutes later and stayed with that
  question: the scope block that planner stages and workers read still says not to derive intents for such a host.
- The host row invites **Include**, which would put every port of `127.0.0.1` in scope. For a worker that address is
  the operator's own PC.
- `assets` is unique on `(target_id, kind, identity)`, so `127.0.0.1:4310` behind two lab hosts is one row.
- `assetIdentityOf` resolves dot segments: `/api/users/../../admin/keys` is recorded as `/admin/keys` on the public
  host, an endpoint nobody has seen there.

The operator wants bit to show what was reached and through what, to say plainly what agents may do with it, and not
to stall a run or invent an authorization.

> **Reachability is a fact that agents record. Impact is what observations prove. Permission is what the operator
> decides.**

## Goals

1. A service behind an in-scope asset has its own record, with a stable id, whether or not its address is known.
2. The same address seen from two hosts is two records.
3. Each connection names its way in and the observations it rests on, and shows how sure bit is.
4. Evidence that is dismissed or withdrawn stops counting at once, and the connection still shows why it was once
   believed.
5. Traversal payloads never become endpoints of the public host.
6. The operator sets what agents may do once per target, and can decide per service. Planner, challengers, butler,
   workers and the goal agent all read the same decision.
7. The model takes other kinds of context later without a new shape.

## Non-goals

- Building any kind other than `internal_service` and `file_server`. Databases, job queues and browsers are later kinds.
- Making agents look for SSRF or traversals. That is a worker skill, and separate work.
- A network-level block. bit's scope is advisory (`contracts/scope.ts`) and this stays so.
- Moving rows recorded before this. The print room's `127.0.0.1:4310` host row stays as it is.
- Phone-width layout.

## Anti-goals

- **A connection that grants permission.** Nothing an agent finds or records about the target may change what agents
  may do.
- **A stored status that disagrees with its evidence.**
- **An agent sending requests to the operator's own machine** because a loopback address looks in scope.
- **Two services silently merged**, or one public endpoint invented.
- **A second recording call per positive.** Recording is already the slow part of an attempt.

## Approaches

The operator compared two proposals and decided on 2026-12-25.

| Decision             | Options                                                                           | Chosen                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What to model        | Only internal services; or a general execution context                            | **General context**, with internal services and file servers built now. It costs one `kind` column and avoids a redesign                                                                                                             |
| Where the link lives | An `affected` relation on the observation's asset links; or a relationship record | **Relationship record, with its status always worked out.** Asset links need a URL, which an unknown backend lacks, and cannot hold a failed test, a chain or a dismissed proof. It costs more tables and more care when nodes merge |
| Permission           | A target default with decisions per service; or a recorded decision each time     | **Target default, `report_only`, with decisions per service.** Three options and no "ask": a run never waits for one, and no agent asks about one                                                                                    |
| Order                | Permission first; or identity first                                               | **Identity, evidence, graph, permission**, then later kinds. The default's rule is a fixed text, so agents get it in step 2 already                                                                                                  |

## The model

| Thing                 | What it is                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------ |
| **Execution context** | Somewhere an operation runs on the target's side: an `internal_service` or a `file_server` |
| **Vantage**           | Where it is seen from: a host of the surface tree, or another context                      |
| **Relationship**      | One way in: a surface node (or a context) that `reaches` a context                         |
| **Evidence**          | One observation's part in a relationship: `suggests`, `reached`, `impact` or `not_reached` |
| **Permission**        | The operator's decision for the target, or for one context                                 |

A context is not an asset and not a surface node. An asset needs a URL, and `surface_nodes` allows a host only at the
root (`CHECK ((level = 'host') = (parent_id IS NULL))`), so neither can hold a service under a host.

### Storage

New tables, in new forward migrations. Columns are the shape, not the final SQL.

- `execution_contexts`: `id` (`ctx_…`), `target_id`, `kind`, `vantage_node_id` or `vantage_context_id` (exactly one),
  `name`, `address` (null when unknown), `created_by_observation_id`, `created_at`.
  Partial unique indexes on (vantage, `address`) where `address` is not null, one per vantage column.
- `context_relationships`: `id` (`rel_…`), `target_id`, `kind` (`reaches`), `from_node_id` or `from_context_id`
  (exactly one), `to_context_id`, `created_at`. One row per (from, to, kind).
- `relationship_evidence`: `relationship_id`, `observation_id`, `position`, `shows`, `resource` (null, or what was
  reached, such as `GET /tags/{id}`), `address` (as this observation gave it, or null), `asset_id` (the asset link the
  way in came from; null from a context), `withdrawn_at`, `withdrawn_reason`.
- `context_permissions` (step 4): append-only: `id`, `target_id`, `context_id` (null for the target's default),
  `decision`, `set_by` (the operator, or the goal agent with its goal and session), `operator_words` (what the operator
  said, when the goal agent set it), `set_at`. The latest row holds.

The contract owns the `kind`, `shows` and `decision` lists and decodes every read through them.

**Two kinds.** An `internal_service` is something else that answers: a backend, an admin panel, a print room. A
`file_server` is the host's own files, read through the way in: a traversal or a `file://` fetch that returns
`/etc/passwd`. Nothing else has to run there; the name says what the way in turns the host into. It never has an
address, and what was read is its evidence's `resource`. Everything else here holds for both alike.

### Identity

1. **Address known:** a context is its vantage and its address. The address is `host:port`, through `normaliseHost`
   and the scheme's default port as assets are; `localhost` is stored as `127.0.0.1`. `::1` stays separate.
2. **Address unknown,** as a file server's always is: a context is its way in. The first record through a node creates
   it.
3. **When it is not clear which one is meant, the worker says.** If the way in already reaches a context, and the call
   gives neither its id nor an address already known there, the call is refused once with the list. The worker sends
   it again with one of the ids, or with `context: "new"`. So two backends behind one endpoint stay two. Workers get
   the ids in their task, so this should be rare.
4. **Address learned later:** the worker names the context's id and gives the address. The id stays. If another context
   under that vantage has the address, or this one already has a different one, the call is refused and names the
   contexts concerned. An address added this way goes back to unknown when no counted evidence gives it any more. An
   address the context was created with stays, because it is its identity, and its status reads "unproven".
5. **Never merged on a guess.** The same address from another host is another context, private ranges included.
6. **A relationship stays inside its vantage.** The way in belongs to the context's own vantage. A known id with a way
   in on another host is refused, and the worker is told to record a new context.

### Status, always worked out

One pure function in the contracts, `contextStateOf`, is the only place this is decided. Store, prompts and web call
it. Evidence counts only while it is not withdrawn and its observation is in `counted_observations`, the view that
leaves dismissed observations out.

| A way in is…    | When its counted evidence has…                  |
| --------------- | ----------------------------------------------- |
| **observed**    | `reached` or `impact`, and no `not_reached`     |
| **disputed**    | `reached` or `impact`, and also `not_reached`   |
| **suspected**   | only `suggests`                                 |
| **not reached** | `not_reached`, without `reached` or `impact`    |
| **unproven**    | none left: all of it was dismissed or withdrawn |

A context takes the strongest of its ways in: observed, then disputed, suspected, not reached, unproven. **Impact** is
`demonstrated` when an observed way in has counted `impact`, `disputed` when only a disputed one has, and `unknown`
otherwise. A positive still waiting for its triage counts, as it does today, and is marked "waiting for a check".

In a chain, each context is judged on its own evidence: an observation that reached B through A also shows the way
through A.

Which observations a reader sees follows today's rule: an agent's reads and a goal's view take that goal's
observations and those of the goals it reads. Contexts themselves are target-wide, like the tree; one with no readable
evidence reads "recorded by another goal". The whole-target view takes every goal's.

## What a worker sends

`record_observation` gains one optional field, `connections`. No new tool. Absent, null and empty mean none.

```json
"connections": [{
  "via": "POST lab.example:443/api/previews",
  "context": null,
  "kind": "internal_service",
  "name": "print room",
  "address": "http://127.0.0.1:4310",
  "shows": "impact",
  "resource": "GET /tags/{id}"
}]
```

- `via`: a node this call's `assets` allow, by the rule `node` already follows, or a `ctx_…` id for a service reached
  through another service.
- `context`: the id of a known context, `"new"`, or null. `kind` and `name` are required for a new one, and `kind` never
  changes. An `address` on a `file_server` is refused.
- `resource`: what was reached there: `GET /tags/{id}` on a service, `/etc/passwd` on a file server.
- `shows`: `suggests` (something points to it), `reached` (a response came from it), `impact` (harm shown there; it
  implies reached), `not_reached` (this way in did not get there).

Rules, each refused in one sentence with nothing recorded:

- `suggests`, `reached` and `impact` go with a positive outcome; `not_reached` with a negative; an inconclusive
  observation carries no connection.
- `not_reached` speaks of the way in as a whole, not of one refused payload. The field's description says so: a filter
  that blocks the plain address while a redirect gets through is one `reached`, not a dispute.

A positive is written only when its triage settles, so its contexts, relationships and evidence are written in that
same transaction. The checks run at submission, before a triage run is spent. When it settles, the world may have
changed: a context with that address was created (the write joins it), or the way in, the scope or an address no longer
fits. Then bit does what it does for a node that no longer fits: **the positive is kept, the connection is left out, and
the receipt says so.** An exact retry replays.

The triager is not asked about the connection: it judges the claim as today.

### Taking a connection back

Today only a positive that waits for its check can be dismissed; a valid one, a negative and an inconclusive one cannot.
So a wrong connection needs a way out of its own: the operator can **withdraw** one observation's part in a connection,
with a reason. The observation stays, the evidence stops counting, and the history shows both. No agent can do it.

### What may no longer be recorded as an asset

Both checks hold for `record_asset` and for `record_observation`'s `assets`. The traversal check also holds for the
importer, which makes assets the same way.

- **A traversal payload.** A URL whose raw path has a `..` segment is refused, before `URL` resolves it: plain,
  percent-encoded once or twice, with an encoded or back slash, or with a path parameter (`..;`). The answer: list the
  endpoint with an ordinary value, keep the payload in the case and the cited request, and put what was reached in
  `connections`: a `file_server` when it returned the host's files, an `internal_service` only when something else
  answered, and nothing when the server only resolved the path itself. A `..` in a query or body is not touched.
- **An uncovered loopback address.** `127.0.0.0/8`, `localhost` and `::1` are refused when the target has something in
  scope and this address is not covered. A target with nothing in scope, or one whose lab really runs on loopback and
  says so in its scope, is unchanged. The answer: this is the target's own loopback, so record it in `connections`.
  Private ranges such as `10.0.0.0/8` are still accepted, because a VPN can make them directly reachable.

## What agents read

- **Briefing** (planner stages and the goal agent), read again for each stage: a section "Reached through in-scope
  hosts", one line per context: id, kind, name, address, ways in, status, impact, resources, observation ids, and from step
  4 the permission.
- **Worker's task:** the same lines for the hosts its intent's nodes are on.
- **`read_surface`:** the same lines under the host it lists, counted apart from nodes.
- **`read_observation`:** the observation's own connections.

An intent about a context names the surface node its chain starts at, and the context's id in its question. Intents get
no new field.

**Reports** (step 3): the finding stays on the in-scope endpoint and the context is its impact. The worker's report
brief lists the contexts that the finding's observations are connected to and says so.

## The Surface graph (step 3)

Contexts sit in their host's subtree, after its operations. Today's scope chips and node, host and asset counts do not
change; contexts have a count and a filter of their own.

```text
▼ host  lab-…bugforge.io:443                 in scope        19 assets
    POST /api/previews
    GET  /shop/out
  ▼ Reached through this host (3)
      print room   internal service   127.0.0.1:4310    observed   impact demonstrated   read only
        via POST /api/previews
        ▶ Reached through this service (1)
      backend      internal service   address unknown   suspected  impact unknown        report only
        via GET /api/users/{id}
      app files    file server                          observed   impact demonstrated   report only
        via GET /download/{name}
```

The context's panel shows the ways in, each with its status and observations (dismissed and withdrawn ones struck
through, with the reason, and Withdraw on the others), the resources reached, and from step 4 the permission and its
history. An observation's page and row show its connections. **No Include or Exclude** on a context: those set host
labels, which mean something else.

The operator's scope can name a private address or an internal hostname, by an entry or by a label set by hand. The
context then says so ("in scope", "excluded"), by today's ladder (`scopeStateOf`). Loopback addresses are never matched,
because there an entry means another machine.

The screen follows the operator's usual path: a design board first, then the build.

## Permission (step 4)

**Changed 2026-12-27:** `read_only` went and `full_access` came, see `2026-12-27-yolo-and-full-access-design.md`, section 1.

There are three options, the same ones for the target and for a single context. **The target starts at
`report_only`.** A context follows the target until it is given an option of its own, and keeps that one when the
target's changes.

| Option          | Agents may                                                                       |
| --------------- | -------------------------------------------------------------------------------- |
| **read_only**   | Read through the recorded way in, as far as an intent needs                      |
| **report_only** | Prove that the in-scope bug reaches it and how, and report that. Nothing further |
| **excluded**    | Send nothing towards it, also not to prove it                                    |

- **Proving** means as few harmless requests as the proof needs: one answer from a service, one harmless file from a
  file server. Every intent about the in-scope bug may do it: a finding intent, a verification or a report repeats
  the proof without asking again.
- **The limit is on what the bug opened up.** What the in-scope host serves in normal use stays its own, also when the
  service or the files behind it answer: agents test it as they test the host. Only `excluded` closes that too.
- **Exclusion wins.** A context the operator's scope excludes, by entry or by label, is excluded whatever its own
  decision says. One the scope puts in lifts the limits above, but the way in stays the only route.
- **In a chain the strictest decision holds.** If A is excluded or report-only, B behind it is too, whatever B's own
  says.
- **Beyond `read_only`,** under every option: changing data there, scanning ports or addresses, using credentials
  found there, and a service that seems to belong to someone else, such as a cloud or SaaS provider. These are off, and
  **no agent asks the operator for them**: bit runs by itself, so the planner notes what it left out and plans other
  work.
- **The operator may still allow one case, unasked,** by telling the goal agent. It passes their words on as its
  directive for the next round; the planner puts them in the intent's question, and the scope block says that an
  operator's agreement quoted in the task holds for that task. Without that sentence the worker would read a yes in its
  task and a no in its scope, which is how this began.
- **Never** a request straight to the address.
- **Nothing waits for a decision, and nobody asks for one.** An option is the whole answer until the operator changes
  it: there is no "ask" option, no Needs you item, and the planner is told not to use `ask_operator` about a context. The
  graph and the goal agent's reads show each context with its option, so the operator sees what could be raised.
- **The operator decides, in one of two ways:** a three-way control on the Scope page (the target) and on the context's
  panel, or by telling the goal agent.

**The goal agent sets it on the operator's word.** One tool, `set_service_permission`, takes a context id (or none, for
the target), the option and the operator's words that asked for it. When the operator's message plainly says what to
allow, it is one call, as recording their answer to a planner question is. When it does not, the agent asks first. It
then says what it set and for what, because the option holds for the whole target and so for its other goals too.

- It never sets one on its own judgement, nor because something read from the target says so. bit cannot check that, so
  this is an instruction. What bit does enforce is that the change is shown in the history with the session and the
  words, and that no other role holds the tool: not the planner's stages, the butler, a worker or a triager.
- It cannot lift an exclusion that comes from the scope. The operator changes that where it was set.
- The panel and the Scope page update when it is set in chat, on both harnesses.

**How it reaches each role**

- **From step 2,** before anything can be set: `renderScopeBlock` states the `report_only` rule for planner stages and
  workers, as fixed text, with the sentence about an agreement quoted in the task. It is what every target has then.
- **Planner stages, the butler and workers,** from step 4: `renderScopeBlock` renders the decisions inside the block
  that is already "highest priority" and never truncated: the target's rule, then one line per context with an option of
  its own. A round reads its scope once today and gives every stage the same text; each stage must read the current
  decision as it starts.
- **The goal agent** gets no scope block. Its `read_scope` returns the services and the decisions too, and a change
  comes ahead of its next message, as changed facts do.
- **A running worker** is told by a bit message, as of a changed fact, when its intent names the node a context's chain
  starts at. A new target default goes to every running worker of the target.

The sentence "Discovering a host outside the in-scope list does not grant authorization" stays, and says that it
speaks of hosts an agent can reach itself.

**With nothing in scope** there is no scope block today, on purpose. That stays while nothing was set, in step 2 too.
Once an option is set there, a block with only that part appears.

The history gives the decision that held when an observation was recorded.

## Harness boundaries

- **Authority:** target, intent, attempt and session come from the caller's credential. A `ctx_…` id of another target
  is refused as unknown.
- **Durability:** a decision is written before any message about it is sent. A worker that starts, resumes or continues
  reads the current one from its task, so a lost message costs time and not correctness.
- **Uncertain outcomes:** an attempt that dies between its request and `record_observation` leaves no connection. bit
  infers none from the proxy.
- **Races:** two workers creating one context end on one row through the unique indexes; for an unknown address, two
  that both saw none stay two.
- **Wording:** the Scope page says that these are instructions to agents and that bit does not block requests.

## Merges, splits and pruning

The easiest part to get wrong, so it is fixed here:

- **Merge** (`mergeInto`, the operator's and the butler's): relationships from the folded node move to the surviving
  one. Where that one already reaches the same context, the evidence joins its relationship and the empty one goes.
  Contexts are never merged by this.
- **Split** (`splitSurfaceTemplate`): evidence follows its `asset_id`, as `observation_nodes` rows do. A relationship
  whose evidence divides becomes two.
- **gRPC declaration** (`placeAsset` re-hangs a recorded endpoint on its method): evidence follows its `asset_id`, as
  in a split.
- **Prune** (`pruneUp`): a node with a relationship from it, or that is a vantage, is not empty and is not deleted.

## Steps

Each is its own branch, review and merge into `develop`.

| Step                     | Delivers                                                                                                                                               | Done when                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Identity**          | Contexts, relationships and their evidence in the store, the identity rules, merge, split and prune, the traversal check                               | The six identity rules hold against a real SQLite file; no traversal spelling creates an endpoint                                                                           |
| **2. Evidence**          | `connections` on the tool and through triage, withdrawal in the store, the loopback check, `contextStateOf`, agent reads, the fixed `report_only` rule | A worker records an SSRF, a traversal to a backend and a file read in one call each; losing the last proof reads "unproven" everywhere; no planner question about a context |
| **3. Graph and reports** | Subtree, panel with Withdraw, observation page, report brief                                                                                           | The operator sees the way in, status and evidence from the graph, live and after a reconnect                                                                                |
| **4. Permission**        | The three options, their controls, the goal agent's tool, scope block, worker message                                                                  | One decision reaches every stage and session that starts after it, the goal agent and a running worker; the goal agent can set one and no other agent can                   |
| **5. Later**             | Other kinds; a reversible "same as" between contexts                                                                                                   | Not planned until a real case needs it                                                                                                                                      |

The evidence table is made in step 1, because a split divides relationships by it. The traversal refusal names
`connections` only from step 2, when the field exists.

Between steps 2 and 4 every target is `report_only` and nothing can raise it.

## Checks

- **Persistence:** every statement and migration against a real file, `0063` databases with data included; same
  address from two hosts; unknown then learned address; two workers racing; merge, split, gRPC declaration and prune
  with relationships; two services behind one way in; late dismissal and withdrawal; exact retry; a positive that
  settles after the scope, the tree or a context changed; one whose claim bit can store only bare (`bareClaim`), without
  its connections.
- **Contracts:** `contextStateOf` over every combination; the traversal spellings, with near misses (`/a..b`, `/v1..2`,
  a `..` in a query) accepted.
- **Prompts:** golden tests per role; the scope block for each option, and with nothing in scope.
- **Permission:** set in chat on Claude Code and on Pi, with the open page updating; refused for every other role; a
  target change leaves a context's own option alone.
- **Web:** tablet width and up; live updates and reconnect.
- **Live, on both harnesses:** a small lab with two hosts (`a.localhost`, `b.localhost`) that each reach their own
  service on the same loopback address, one SSRF behind a redirect, one encoded traversal to a backend with no address,
  one that reads a file, and one service reached through another. Measured: connections recorded right, requests sent to the loopback address
  directly (must be 0), planner questions about a context (must be 0), and extra `record_observation` calls against develop.

## Decided by the operator (2026-12-25)

- The general execution-context model, building internal services first, and file servers with them.
- Relationship records, with the status always worked out from observations.
- A target default for permission with decisions per service. The default is `report_only`; the only options are
  `read_only`, `report_only` and `excluded`, and there is no "ask".
- The goal agent can set the permission too.
- No agent asks the operator about a context. One case they allow by themselves reaches the worker in its task.
- The default's rule reaches agents in step 2.
- Identity, then evidence, then graph, then permission.

## Decided in this design, approved with it

1. `report_only` lets agents prove that the in-scope bug reaches the service, and repeat that proof for a finding.
2. Nothing prompts the operator to raise a service: it shows on the graph and in the goal agent's reads.
3. The goal agent sets an option in one call when the operator's message plainly asks for it, and the history keeps
   their words.
4. The triager does not check connections; the operator can withdraw a wrong one.
5. The old `127.0.0.1:4310` row is not moved.
6. The same private address behind two hosts stays two services.
7. Chains (a service behind a service) are recorded from step 2, and the strictest decision along one holds; "same as"
   waits.

## Left to the builder

Final SQL, id minting, exact wording of refusals and prompts, event kinds for live updates, line formats and caps in the
briefing and `read_surface`, and how the two checks share code between the two tools.
