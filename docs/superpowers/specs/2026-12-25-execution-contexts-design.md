# Execution contexts: services reached through an in-scope asset — design

Date: 2026-12-25. Status: **draft, waiting for the operator's approval.**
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
  question: the scope block every agent reads still says not to derive intents for such a host.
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
4. A dismissed observation stops counting at once, and the connection still shows why it was once believed.
5. Traversal payloads never become endpoints of the public host.
6. The operator sets what agents may do once per target, and can decide per service. Planner, challengers, butler,
   workers and the goal agent all read the same decision.
7. The model takes other kinds of context later without a new shape.

## Non-goals

- Building any kind other than `internal_service`. Databases, job queues, filesystems and browsers are later kinds.
- Making agents look for SSRF or traversals. That is a worker skill, and separate work.
- A network-level block. bit's scope is advisory (`contracts/scope.ts`) and this stays so.
- Moving rows recorded before this. The print room's `127.0.0.1:4310` host row stays as it is.
- Phone-width layout.

## Anti-goals

- **A connection that grants permission.** Nothing an agent records may change what agents may do.
- **A stored status that disagrees with its evidence.**
- **An agent sending requests to the operator's own machine** because a loopback address looks in scope.
- **Two services silently merged**, or one public endpoint invented.
- **A second recording call per positive.** Recording is already the slow part of an attempt.

## Approaches

The operator compared two proposals and decided on 2026-12-25.

| Decision             | Options                                                                           | Chosen                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What to model        | Only internal services; or a general execution context                            | **General context**, with only internal services built now. It costs one `kind` column and avoids a redesign                                                                                                                         |
| Where the link lives | An `affected` relation on the observation's asset links; or a relationship record | **Relationship record, with its status always worked out.** Asset links need a URL, which an unknown backend lacks, and cannot hold a failed test, a chain or a dismissed proof. It costs more tables and more care when nodes merge |
| Permission           | A target default with decisions per service; or a recorded decision each time     | **Target default, "ask each time", with decisions per service**                                                                                                                                                                      |
| Order                | Permission first; or identity first                                               | **Identity, evidence, graph, permission**, then later kinds. Runs keep stalling on these questions until the fourth step                                                                                                             |

## The model

| Thing                 | What it is                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------ |
| **Execution context** | Somewhere an operation runs on the target's side. Now always `internal_service`            |
| **Vantage**           | Where it is seen from: a host of the surface tree, or another context                      |
| **Relationship**      | One way in: a surface node (or a context) that `reaches` a context                         |
| **Evidence**          | One observation's part in a relationship: `suggests`, `reached`, `impact` or `not_reached` |
| **Permission**        | The operator's decision for the target, or for one context                                 |

A context is not an asset and not a surface node. An asset needs a URL, and `surface_nodes` allows a host only at the
root (`CHECK ((level = 'host') = (parent_id IS NULL))`), so neither can hold a service under a host.

### Storage

New tables, in new forward migrations. Columns are the shape, not the final SQL.

- `execution_contexts`: `id` (`ctx_…`), `target_id`, `kind`, `vantage_node_id` or `vantage_context_id` (exactly one),
  `name`, `address` (null when unknown), `address_observation_id`, `created_by_observation_id`, `created_at`.
  Partial unique indexes on (vantage, `address`) where `address` is not null, one per vantage column.
- `context_relationships`: `id` (`rel_…`), `target_id`, `kind` (`reaches`), `from_node_id` or `from_context_id`
  (exactly one), `to_context_id`, `created_at`. One row per (from, to, kind).
- `relationship_evidence`: `relationship_id`, `observation_id`, `position`, `shows`, `resource` (null, or what was
  reached, such as `GET /tags/{id}`), `asset_id` (the asset link the way in came from; null from a context).
- `context_permissions` (step 4): append-only: `id`, `target_id`, `context_id` (null for the target's default),
  `decision`, `note`, `set_by`, `set_at`. The latest row holds.

The contract owns the `kind`, `shows` and `decision` lists and decodes every read through them.

### Identity

1. **Address known:** a context is its vantage and its address. The address is `host:port`, through `normaliseHost`
   and the scheme's default port as assets are; `localhost` is stored as `127.0.0.1`. `::1` stays separate.
2. **Address unknown:** a context is its way in. A second record through the same node, also without an address,
   lands on the same context.
3. **Address learned later:** the worker names the context's id and gives the address. The id stays; the observation
   that taught it is kept. If a context with that address already exists under the vantage, or this one has another
   address, the call is refused and names the context to use.
4. **Never merged on a guess.** The same address from another host is another context, private ranges included. An
   endpoint merge can leave two unknown-address contexts under one way in; a worker must then name one by id, and is
   refused with the ids if it does not.
5. **A relationship stays inside its vantage.** The way in belongs to the context's own vantage. A known id with a way
   in on another host is refused, and the worker is told to record a new context.

### Status, always worked out

One pure function in the contracts, `contextStateOf`, is the only place this is decided. Store, prompts and web call
it. Evidence counts only while its observation is in `counted_observations`, the view that leaves dismissed
observations out.

| A way in is…    | When its counted evidence has…                |
| --------------- | --------------------------------------------- |
| **observed**    | `reached` or `impact`, and no `not_reached`   |
| **disputed**    | `reached` or `impact`, and also `not_reached` |
| **suspected**   | only `suggests`                               |
| **not reached** | `not_reached`, without `reached` or `impact`  |
| **unproven**    | none left: every observation was dismissed    |

A context takes the strongest of its ways in: observed, then disputed, suspected, not reached, unproven. **Impact** is
`demonstrated` when an observed way in has counted `impact`, `disputed` when only a disputed one has, and `unknown`
otherwise. A positive still waiting for its triage counts, as it does today, and is marked "waiting for a check".

Which observations a reader sees follows today's rule: an agent's reads and a goal's view take that goal's
observations and those of the goals it reads. Contexts themselves are target-wide, like the tree; one with no readable
evidence reads "recorded by another goal". The whole-target view takes every goal's.

## What a worker sends

`record_observation` gains one optional field, `connections`. No new tool. Absent, null and empty mean none.

```json
"connections": [{
  "via": "POST lab.example:443/api/previews",
  "context": null,
  "name": "print room",
  "address": "http://127.0.0.1:4310",
  "shows": "impact",
  "resource": "GET /tags/{id}"
}]
```

- `via`: a node this call's `assets` allow, by the rule `node` already follows, or a `ctx_…` id for a service reached
  through another service.
- `context`: the id of a known context, or null. `name` is required for a new one.
- `shows`: `suggests` (something points to it), `reached` (a response came from it), `impact` (harm shown there; it
  implies reached), `not_reached` (this way in did not get there).

Rules, each refused in one sentence with nothing recorded:

- `suggests`, `reached` and `impact` go with a positive outcome; `not_reached` with a negative; an inconclusive
  observation carries no connection.
- `not_reached` speaks of the way in as a whole, not of one refused payload. The field's description says so: a filter
  that blocks the plain address while a redirect gets through is one `reached`, not a dispute.

A positive is written only when its triage settles, so its contexts, relationships and evidence are written in that
same transaction. Checks run at submission and again when it settles. If another worker created the same context while
the triager ran, the settling write joins it and never fails for it. An exact retry replays.

The triager is not asked about the connection: it judges the claim as today. A wrong connection is taken back by
dismissing its observation.

### What may no longer be recorded as an asset

Both checks hold for `record_asset` and for `record_observation`'s `assets`.

- **A traversal payload.** A URL whose raw path has a `..` segment is refused, before `URL` resolves it: plain,
  percent-encoded once or twice, with an encoded or back slash, or with a path parameter (`..;`). The answer: list the
  endpoint with an ordinary value, keep the payload in the case and the cited request, and put what was reached in
  `connections`. A `..` in a query or body is not touched.
- **An uncovered loopback address.** `127.0.0.0/8`, `localhost` and `::1` are refused when the target has something in
  scope and this address is not covered. A target with nothing in scope, or one whose lab really runs on loopback and
  says so in its scope, is unchanged. The answer: this is the target's own loopback, so record it in `connections`.
  Private ranges such as `10.0.0.0/8` are still accepted, because a VPN can make them directly reachable.

## What agents read

- **Briefing** (planner stages and the goal agent): a section "Services behind in-scope hosts", one line per context:
  id, name, address, ways in, status, impact, resources, observation ids, and from step 4 the permission.
- **Worker's task:** the same lines for the hosts its intent's nodes are on.
- **`read_surface`:** the same lines under the host it lists, counted apart from nodes.
- **`read_observation`:** the observation's own connections.

An intent about a context names its way in as its node, and the context's id in its question. Intents get no new field.

**Reports** (step 3): the finding stays on the in-scope endpoint and the context is its impact. The worker's report
brief lists the contexts that the finding's observations are connected to and says so.

## The Surface graph (step 3)

Contexts sit in their host's subtree, after its operations. Today's scope chips and node, host and asset counts do not
change; contexts have a count and a filter of their own.

```text
▼ host  lab-…bugforge.io:443                 in scope        19 assets
    POST /api/previews
    GET  /shop/out
  ▼ Internal services (2)
      print room   127.0.0.1:4310            observed   impact demonstrated   read-only
        via POST /api/previews
        ▶ Internal services (1)
      backend      address unknown           suspected  impact unknown        ask first
        via GET /api/users/{id}
```

The context's panel shows the ways in, each with its status and observations (dismissed ones struck through, with the
reason), the resources reached, and from step 4 the permission and its history. An observation's page and row show its
connections. **No Include or Exclude** on a context: those set host labels, which mean something else.

A scope entry can name a private address or an internal hostname. The context then says so ("in scope", "excluded").
Loopback addresses are never matched against entries, because a loopback entry means another machine.

The screen follows the operator's usual path: a design board first, then the build.

## Permission (step 4)

The target's default is **ask** until the operator changes it on the Scope page: `ask`, `read_only` or `report_only`.
On one context the operator chooses `read_only`, `report_only` or `excluded`, or goes back to the default.

| Decision        | Agents may                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| **ask**         | Prove that the in-scope bug reaches it, with one harmless request. Then leave it until the operator decides |
| **read_only**   | Read through the recorded way in, as far as an intent needs                                                 |
| **report_only** | Prove that it is reached and record it. Nothing further                                                     |
| **excluded**    | Send nothing towards it, also not to prove it                                                               |

- **Exclusion wins.** An `out` scope entry covering the address excludes the context, whatever its own decision says. An
  `in` entry covering it lifts the limits above, but the way in stays the only route.
- **Always asked for, under every decision:** changing data there, scanning ports or addresses, using credentials found
  there, and a service that seems to belong to someone else, such as a cloud or SaaS provider. The planner asks with
  `ask_operator`, as today.
- **Never** a request straight to the address.
- **bit raises the question itself.** When a context under `ask` becomes observed and has no decision of its own, it is an
  item on the Needs you page, with buttons for the three decisions. The round is not held, and the planner is told that
  bit has asked, so it plans other work and does not ask again.
- **Only the operator decides,** on Needs you, the graph's panel or the Scope page. No agent tool writes a decision. The
  goal agent, told one in chat, says where to press.

`renderScopeBlock` renders it for every role, inside the block that is already "highest priority" and never truncated:
the target's rule, then one line per context whose decision differs. The sentence "Discovering a host outside the
in-scope list does not grant authorization" stays, and says that it speaks of hosts an agent can reach itself.

A running worker is told of a change by a bit message, as it is of a changed fact, when its intent names a way in to
that context; a new target default goes to every running worker of the target. The history gives the decision that
held when an observation was recorded.

## Harness boundaries

- **Authority:** target, intent, attempt and session come from the caller's credential. A `ctx_…` id of another target is
  refused as unknown.
- **Durability:** a decision is written before any message about it is sent. A worker that starts, resumes or continues
  reads the current one from its task, so a lost message costs time and not correctness.
- **Uncertain outcomes:** an attempt that dies between its request and `record_observation` leaves no connection. bit
  infers none from the proxy.
- **Races:** two workers creating one context end on one row through the unique indexes; for an unknown address, the write
  transaction looks up the way in first.
- **Wording:** the Scope page says that these are instructions to agents and that bit does not block requests.

## Merges, splits and pruning

The easiest part to get wrong, so it is fixed here:

- **Merge** (`mergeInto`, the operator's and the butler's): relationships from the folded node move to the surviving one.
  Where that one already reaches the same context, the evidence joins its relationship and the empty one goes. Contexts
  are never merged by this.
- **Split** (`splitSurfaceTemplate`): evidence follows its `asset_id`, as `observation_nodes` rows do. A relationship whose
  evidence divides becomes two.
- **Prune** (`pruneUp`): a node with a relationship from it, or that is a vantage, is not empty and is not deleted.

## Steps

Each is its own branch, review and merge into `develop`.

| Step                     | Delivers                                                                                     | Done when                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **1. Identity**          | `execution_contexts`, the identity rules in the store, the traversal check                   | The five identity rules hold against a real SQLite file; no traversal spelling creates an endpoint               |
| **2. Evidence**          | Relationships and evidence, `connections`, the loopback check, `contextStateOf`, agent reads | A worker records an SSRF and a traversal in one call each; dismissing the last proof reads "unproven" everywhere |
| **3. Graph and reports** | Subtree, panel, observation page, report brief                                               | The operator sees the way in, status and evidence from the graph, live and after a reconnect                     |
| **4. Permission**        | Default, decisions, Needs you item, scope block, worker message                              | One decision reaches every role's next prompt and a running worker, and no agent can write one                   |
| **5. Later**             | Other kinds; a reversible "same as" between contexts                                         | Not planned until a real case needs it                                                                           |

Between steps 2 and 4 agents see contexts under today's scope text, so the planner still asks. The stopgap is an approved
fact on the whole target.

## Checks

- **Persistence:** every statement and migration against a real file, `0063` databases with data included; same address
  from two hosts; unknown then learned address; two workers racing; merge, split and prune with relationships; late
  dismissal; exact retry; a positive that settles after another worker's write.
- **Contracts:** `contextStateOf` over every combination; the traversal spellings, with near misses (`/a..b`, `/v1..2`,
  a `..` in a query) accepted.
- **Prompts:** golden tests per role; the scope block for each decision, and with nothing in scope.
- **Web:** tablet width and up; live updates and reconnect.
- **Live, on both harnesses:** a small lab with two hosts (`a.localhost`, `b.localhost`) that each reach their own
  service on the same loopback address, one SSRF behind a redirect, one encoded traversal to a backend with no address,
  and one service reached through another. Measured: connections recorded right, requests sent to the loopback address
  directly (must be 0), and extra `record_observation` calls against develop.

## Decided by the operator (2026-12-25)

- The general execution-context model, building internal services first.
- Relationship records, with the status always worked out from observations.
- A target default for permission with decisions per service.
- Identity, then evidence, then graph, then permission.

## Decided in this design, for the operator to check

1. "Ask each time" still lets a worker send one harmless request that proves the service is reached.
2. bit raises the question itself on Needs you, instead of the planner asking.
3. A decision is made only with a button. Telling the goal agent in chat does not set it.
4. The triager does not check connections.
5. The old `127.0.0.1:4310` row is not moved.
6. The same private address behind two hosts stays two services.
7. Chains (a service behind a service) are recorded from step 2; "same as" waits.

## Left to the builder

Final SQL, id minting, exact wording of refusals and prompts, event kinds for live updates, line formats and caps in the
briefing and `read_surface`, and how the two checks share code between the two tools.
