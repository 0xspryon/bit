/**
 * The surface tree (surface tree ST1): the target's API as a tree of nodes, built from the
 * assets and operations agents record.
 *
 * ## The levels
 *
 * **host → transport → namespace… → operation → member.** Raw assets stay the leaves of the
 * levels above `member`: an asset's identity is unchanged, and every asset hangs under exactly
 * one node.
 *
 * **Members** (encv): what a request carries besides its path and method, by name — a
 * cookie, a header, a query, body or path parameter, a fragment parameter. A member is made
 * by the observation that names it on one of its asset links, in that observation's
 * transaction, and is an **address**: an observation's link, an untested dimension's `about`
 * and an intent's `nodes` name it as they name any node. It is never a dedup key: every
 * sighting stays its own observation.
 *
 * | Kind       | Hangs under                                        | Spelled             |
 * | ---------- | -------------------------------------------------- | ------------------- |
 * | `cookie`   | the host the request was sent to                   | `cookie: session`   |
 * | `header`   | the host the request was sent to (name lowercased) | `header: x-tenant`  |
 * | `query`    | the operation that carried it                      | `query: state`      |
 * | `body`     | the operation (a nested JSON field by dots)        | `body: user.id`     |
 * | `path`     | the operation (the template's name, or the part's) | `path: id`          |
 * | `fragment` | the operation whose URL carried it                 | `fragment: token`   |
 *
 * A cookie and a header hang under the host, not the operation: they travel with every
 * request to it, whichever operation it was. A cookie whose domain covers several hosts
 * hangs under each host it was seen sent to; the open questions a worker is shown at record
 * time join same-named members across the target ({@link memberKeyOf}), so the two are one
 * question's address. A member below a REST operation moves with it when the operator
 * merges or splits the path segment above it: a merge folds two same-named members into
 * one, and a split takes the split-out assets' sightings to a copy of the member under the
 * new literal.
 *
 * | Protocol  | What the nodes are                                                          |
 * | --------- | --------------------------------------------------------------------------- |
 * | `rest`    | host → one namespace per path segment → the method (an operation)           |
 * | `graphql` | … → the endpoint (a transport) → the type → the field                       |
 * | `jsonrpc` | … → the endpoint (a transport) → one namespace per dotted prefix → method   |
 * | `mcp`     | … → the endpoint (a transport) → the MCP method → the tool, resource, prompt |
 * | `grpc`    | … → `grpc:/` (a transport) → package parts → service → method                |
 *
 * **gRPC hangs under the path it is served at** (surface tree ST3a). A native gRPC method's
 * path is `/package.Service/Method` and nothing else, so its `grpc:/` transport is the
 * host's own. A gRPC-web or Connect gateway mounted at a prefix
 * (`/api/grpc/acme.Orders/Get`) puts the transport under that prefix's REST namespace —
 * host → `/api` → `/grpc` → `grpc:/` → `acme` → `Orders` → `/Get` — the same `/api` and
 * `/grpc` nodes a plain endpoint under them hangs below. So what is recorded on `/api`, and
 * later a constraint on it, is above the method as it is above `GET /api/orders`; and two
 * gateways at two prefixes of one `host:port` are two subtrees. The prefix's segments are
 * path segments like any other: an id-like one is the parent's template, and a merge or a
 * split of one moves the gRPC methods below it with everything else. Below the transport the
 * nodes are the same in both cases, and so is the last part of the path, `grpc:<key>`.
 *
 * A REST path segment that reads as an id (a number, a UUID, long hex: {@link isIdSegment})
 * is one **template** node, `{id}`, shared by every such segment under the same parent. That
 * is the only inference there is; the operator corrects it by merging and splitting.
 *
 * The same inference reads an MCP resource's URI ({@link resourceUriTemplateOf}): a worker
 * that keys a resource by the one it read — `resources/read order://201` — is recorded on
 * `resources/read order://{id}`, the node every other order lands on. An MCP resource is
 * one operation node whose key is the whole templated URI, so there is nothing for a merge
 * or a split to take: those work on REST path nodes, one per segment, and read the raw
 * segments back from the assets' own paths. A resource's raw URI is not kept anywhere.
 *
 * ## The node path
 *
 * Every node has one canonical, printable path. It is what an agent passes back, verbatim,
 * to name a node, and it is resolved by exact match. The grammar, by what the node is:
 *
 * ```
 * host                    <host>:<port>                      127.0.0.1:8080
 * REST namespace          <host>:<port><path>                127.0.0.1:8080/api/orders/{id}
 * REST operation          <METHOD> <host>:<port><path>       GET 127.0.0.1:8080/api/orders/{id}
 * HTTP transport          <METHOD> <host>:<port><path>       POST 127.0.0.1:8080/graphql
 * below an HTTP transport <transport> <protocol>:<key>       POST 127.0.0.1:8080/graphql graphql:Mutation.refundOrder
 *                                                            POST 127.0.0.1:8080/graphql graphql:Mutation
 *                                                            POST 127.0.0.1:8080/rpc jsonrpc:orders.refund
 *                                                            POST 127.0.0.1:8080/mcp mcp:tools/call search_orders
 * gRPC                    <host>:<port> grpc:<key>           127.0.0.1:8443 grpc:/acme.orders.v1.OrderService/GetOrder
 *                                                            127.0.0.1:8443 grpc:/acme.orders (a namespace)
 *                                                            127.0.0.1:8443 grpc:/ (all native gRPC on the host)
 * gRPC under a prefix     <host>:<port><path> grpc:<key>     127.0.0.1:8080/api/grpc grpc:/acme.Orders/Get
 *                                                            127.0.0.1:8080/api/grpc grpc:/ (all gRPC served under /api/grpc)
 * member                  <parent's path> <kind>: <name>     127.0.0.1:8080 cookie: session
 *                                                            GET 127.0.0.1:8080/oauth/callback query: state
 *                                                            POST 127.0.0.1:8080/graphql graphql:Mutation.login body: input.token
 * ```
 *
 * - `<host>` is the asset's normalised host, bracketed when it is an IPv6 literal, and the
 *   port is always explicit — the same `host:port` a host asset's identity is.
 * - `<path>` is the URL path with its template segments as `{name}`. `<host>:<port>` alone
 *   is the host; `<host>:<port>/` is the path `/`. A trailing slash is its own node, as it is
 *   its own asset.
 * - An operation's path ends with its protocol and its canonical key, so the path of a
 *   declared operation is always `<where it is carried> <protocol>:<key>`. A namespace above
 *   it is the same with the key cut at a boundary. Where it is carried is an endpoint for
 *   `graphql`, `jsonrpc` and `mcp` (`POST <host>:<port>/graphql`), and for `grpc` the place
 *   its path starts from: the host, or the REST namespace of a gateway's prefix
 *   (`<host>:<port>/api/grpc`), which is why no method stands before it.
 * - Parts are separated by single spaces. No part holds a space except an MCP key, whose
 *   method and name are separated by one (`mcp:tools/call search_orders`).
 *
 * `{` and `}` cannot appear in a URL path (`URL` percent-encodes them), so `{name}` in a
 * path always means a template node and never a literal segment.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/**
 * The protocols an operation can be declared in.
 *
 * `rest` is what an endpoint is when nothing is declared: its operation is its method on its
 * path, which bit derives from the asset. The other four name an operation the URL does not
 * show.
 */
export const OperationProtocol = Schema.Literals([
  "rest",
  "graphql",
  "grpc",
  "jsonrpc",
  "mcp",
]);
export type OperationProtocol = typeof OperationProtocol.Type;

/** What a tool that takes an asset's URL says of a traversal (`traversalRefusalOf`). */
export const TRAVERSAL_URL_RULE =
  "A path with a .. segment, encoded or not, is refused: give the endpoint it was sent to, with one ordinary value for the whole payload (/api/users/7, not /api/users/../../admin).";

/** What the `operation` parameter of `record_asset` and of an asset link says. */
export const ASSET_OPERATION_DESCRIPTION =
  "The API operation this request carried, when the URL does not show it. Leave it out (or null) for a plain HTTP endpoint: its operation is its method and path. graphql: the schema coordinate of the field selected, like Query.orders or Mutation.refundOrder (not the client's operation name). grpc (also gRPC-web and Connect): the request path without a gateway's prefix, /package.Service/Method. jsonrpc: the body's method alone, like orders.refund. mcp: tools/call <tool name>, prompts/get <prompt name>, or resources/read <uri template> — the template every such resource shares, not the one resource you read: resources/read order://{id} is right, resources/read order://201 is wrong. One operation per entry: a request that carried two is listed twice, once with each.";

/**
 * One declared operation, as `record_asset` and an observation's asset link take it.
 *
 * The key's grammar is not checked here: `operationIdentityOf` checks it and refuses with a
 * sentence that says what a valid key of that protocol looks like.
 */
export const AssetOperationInput = Schema.Struct({
  protocol: OperationProtocol.annotate({
    description:
      "rest, graphql, grpc (also gRPC-web and Connect), jsonrpc or mcp.",
  }),
  key: Schema.String.annotate({
    description:
      "The operation in its protocol's own form: Mutation.refundOrder; /package.Service/Method; orders.refund; tools/call search_orders; resources/read order://{id}.",
  }),
});
export type AssetOperationInput = typeof AssetOperationInput.Type;

/** A node's level. */
export const SurfaceLevel = Schema.Literals([
  "host",
  "transport",
  "namespace",
  "operation",
  "member",
]);
export type SurfaceLevel = typeof SurfaceLevel.Type;

/* ── Members (encv) ──────────────────────────────────────────────────────── */

/**
 * Where a member travels: the first six in the request, the last two in its response (fun,
 * R1-L5), so a field the response returned is never read as one the client sends. A cookie
 * is one kind both ways: the cookie a response sets is the one later requests carry.
 *
 * A member recorded before the response kinds existed keeps its key: `body: avatar` reads
 * as a request-body field, whatever the worker meant then. Its sightings and questions stay
 * on it; naming `response body: avatar` makes the response's own node beside it.
 */
export const MEMBER_KINDS = [
  "cookie",
  "header",
  "query",
  "body",
  "path",
  "fragment",
  "response header",
  "response body",
] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/**
 * Whether a member of this kind hangs under the host (a cookie, a header either way) or the
 * operation.
 */
export const memberHangsOnHost = (kind: MemberKind): boolean =>
  kind === "cookie" || kind === "header" || kind === "response header";

/** A member kind as a pattern that takes any spelling {@link memberKeyOf} reads. */
export const MEMBER_KIND_PATTERN = MEMBER_KINDS.map((kind) =>
  kind.replace(" ", "[\\s_-]+"),
).join("|");

/** One member as bit keeps it: its kind, its name, and its key — the node's key, `cookie: session`. */
export interface MemberIdentity {
  readonly kind: MemberKind;
  readonly name: string;
  readonly key: string;
}

/** What a member spelling that does not read is answered with. */
export interface MemberRefusal {
  readonly _tag: "refused";
  readonly detail: string;
}

/** The longest member name bit keeps. */
const MEMBER_NAME_MAX = 200;

/** The sentence every refused member spelling ends with: what a good one looks like. */
export const MEMBER_SPELLING =
  "A member is <kind>: <name>, the kind one of cookie, header, query, body, path or fragment for what the request carried, or response header or response body for what its response returned (a cookie a response set is a cookie): cookie: session, header: x-tenant, query: state, body: user.id (a nested JSON field by dots), path: id, fragment: access_token, response body: avatar, response header: x-request-id";

/**
 * A member spelling (`cookie: session`, `Header:X-Tenant`) as bit keeps it, or why it does
 * not read. The kind is case-insensitive and written lowercase, a two-word kind with one
 * space (`Response-Body` is `response body`); a header's name, either way, is
 * lowercased (HTTP header names are case-insensitive); every other name is kept as written,
 * trimmed. One space follows the colon in the key.
 */
export const memberKeyOf = (
  spelling: string,
): MemberIdentity | MemberRefusal => {
  const colon = spelling.indexOf(":");
  const kindWord = (colon === -1 ? spelling : spelling.slice(0, colon))
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, " ");
  const kind = MEMBER_KINDS.find((each) => each === kindWord);
  if (colon === -1 || kind === undefined)
    return {
      _tag: "refused",
      detail: `'${spelling}' is not a member. ${MEMBER_SPELLING}`,
    };
  const raw = spelling.slice(colon + 1).trim();
  const name =
    kind === "header" || kind === "response header" ? raw.toLowerCase() : raw;
  if (
    name === "" ||
    Array.from(name).some((char) => {
      const code = char.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  )
    return {
      _tag: "refused",
      detail: `'${spelling}' names no ${kind}: the name after the colon is empty or holds a line break. ${MEMBER_SPELLING}`,
    };
  if (Array.from(name).length > MEMBER_NAME_MAX)
    return {
      _tag: "refused",
      detail: `'${spelling}' has a name longer than ${String(MEMBER_NAME_MAX)} characters. ${MEMBER_SPELLING}`,
    };
  return { kind, name, key: `${kind}: ${name}` };
};

/** Whether {@link memberKeyOf} refused. */
export const isMemberRefusal = (
  value: MemberIdentity | MemberRefusal,
): value is MemberRefusal => "_tag" in value;

/** What the `members` parameter of an asset link says. */
export const ASSET_MEMBERS_DESCRIPTION =
  "What this request carried, or its response returned, that the observation is about, besides its url and method, by name: cookie: session, header: x-tenant, query: state, body: user.id (a nested JSON field by dots), path: id, fragment: access_token; from the response, response body: avatar or response header: x-request-id (a cookie it set is cookie: …). Each becomes a node of the surface tree — a cookie or header under the host, any other under this entry's operation — which an untested dimension's about and an intent's nodes can name. A host link (no method) carries only cookies and headers. Leave it out when the observation is about the request as a whole.";

/** One node of a chain, from the host down: what {@link surfaceNodePath} reads. */
export interface SurfaceNodeStep {
  readonly level: SurfaceLevel;
  /** Null for a host; `rest` for a node made from the URL. */
  readonly protocol: OperationProtocol | null;
  readonly key: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LONG_HEX = /^[0-9a-f]{16,}$/iu;
const NUMBER = /^\d+$/u;
/** 26 Crockford base-32 characters — no I, L, O or U — whose first is 0–7, in any case. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/u;

/**
 * A path segment that reads as an id: a number, a UUID, a ULID, or a long hex string. An id
 * with a prefix (`ex_2625c5ee236e`) is not one here: it reads like any other word, and the
 * butler merges those (round graphids). Migration 0038 keeps its own frozen copy.
 */
export const isIdSegment = (segment: string): boolean =>
  NUMBER.test(segment) ||
  UUID.test(segment) ||
  ULID.test(segment) ||
  LONG_HEX.test(segment);

/** What stands for an id-like part wherever the inference finds one. */
const INFERRED_TEMPLATE = "{id}";

/**
 * An MCP resource URI with its id-like parts as `{id}`: `order://201` and `order://202` are
 * both `order://{id}`, and `shop://orders/17/lines/3` is `shop://orders/{id}/lines/{id}`.
 *
 * The parts are what `/` separates after the scheme, up to a query or a fragment, each read
 * by {@link isIdSegment} — the tree's one inference, here on a declared key. A URI that is
 * already a template (`order://{id}`, `order://{order_id}`) comes back as it was.
 */
export const resourceUriTemplateOf = (uri: string): string => {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.exec(uri)?.[0] ?? "";
  const rest = uri.slice(scheme.length);
  const cut = rest.search(/[?#]/u);
  const path = cut === -1 ? rest : rest.slice(0, cut);
  return `${scheme}${path
    .split("/")
    .map((part) => (isIdSegment(part) ? INFERRED_TEMPLATE : part))
    .join("/")}${cut === -1 ? "" : rest.slice(cut)}`;
};

/** The key of the template node inference makes: `/{id}`. */
export const INFERRED_TEMPLATE_KEY = `/${INFERRED_TEMPLATE}`;

const TEMPLATE_KEY = /^\/\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;

/** Whether a REST namespace key is a template (`/{id}`, `/{name}`). */
export const isTemplateKey = (key: string): boolean => TEMPLATE_KEY.test(key);

/** A template's name, as an operator may give one: letters, digits and underscores. */
export const isTemplateName = (name: string): boolean =>
  /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name);

/**
 * The segments of a URL path, in order: `/api/orders/17` is `api`, `orders`, `17`; `/` is
 * one empty segment, and so is a trailing slash's.
 */
export const pathSegments = (path: string): readonly string[] =>
  (path.startsWith("/") ? path.slice(1) : path).split("/");

/**
 * The key of the REST namespace node one path segment falls under when nothing else says:
 * `/{id}` for an id-like segment ({@link isIdSegment}), the segment itself otherwise.
 *
 * The one inference of the tree. Everything that shows a template — a node path, the
 * briefing's coverage — reads the tree this wrote, and does not infer again.
 */
export const segmentKeyOf = (
  segment: string,
): { readonly key: string; readonly inferred: boolean } =>
  isIdSegment(segment)
    ? { key: INFERRED_TEMPLATE_KEY, inferred: true }
    : { key: `/${segment}`, inferred: false };

/** What goes between a declared node and the one above it, in a path. */
const separatorOf = (
  step: SurfaceNodeStep,
  parent: SurfaceNodeStep | undefined,
): string => {
  if (step.protocol === "mcp") return " ";
  if (step.protocol === "grpc") {
    // A method's key carries its slash (`/GetOrder`), as a REST segment's does: a service
    // `B` and a method `B` under one package part are then two keys.
    return parent?.level === "transport" || step.key.startsWith("/") ? "" : ".";
  }
  return ".";
};

/**
 * The canonical path of the last node of a chain (see the grammar above). `chain` runs from
 * the host down to the node, the node included.
 */
export const surfaceNodePath = (chain: readonly SurfaceNodeStep[]): string => {
  let location = "";
  let method: string | undefined;
  let declared = "";
  let member = "";
  let previous: SurfaceNodeStep | undefined;
  for (const step of chain) {
    if (step.level === "member") member += ` ${step.key}`;
    else if (step.level === "host") location = step.key;
    else if (step.protocol === "rest") {
      if (step.level === "namespace") location += step.key;
      else method = step.key;
    } else if (declared === "") declared = ` ${step.key}`;
    else declared += `${separatorOf(step, previous)}${step.key}`;
    previous = step;
  }
  return `${method === undefined ? "" : `${method} `}${location}${declared}${member}`;
};

/**
 * One node of a target's surface tree, as the browser route returns it.
 *
 * The counts are of what is **on** the node (`assets`, `observations`) and of the node with
 * everything below it (`assetsBelow`, `observationsBelow`). An observation is counted once
 * per node however many of its links land there, and is not counted once it was dismissed.
 */
export const SurfaceNodeView = Schema.Struct({
  nodeId: Schema.String,
  /** Null for a host. */
  parentId: Schema.NullOr(Schema.String),
  level: SurfaceLevel,
  /** Null for a host. */
  protocol: Schema.NullOr(OperationProtocol),
  key: Schema.String,
  /** The node's canonical path: what names it. */
  path: Schema.String,
  /** How many nodes are above it: 0 for a host. */
  depth: Schema.Int,
  /** Whether it stands for several path segments (`{id}`, `{name}`). */
  template: Schema.Boolean,
  /**
   * Whether this is the template id-like segments (a number, a UUID, a ULID, long hex) recorded
   * under its parent land in. It means that and nothing else, and at most one node under a
   * parent has it.
   *
   * It follows the segments, not the name or who made the node: it stays through a rename,
   * and a merge that takes the inferred template in — in whatever order its paths are
   * given, or by renaming it onto a sibling — leaves it on the template that results. A
   * template named `{id}` has it when the parent has no other such template, whether the
   * inference made it or the operator did. False for every other template: one the operator
   * made under a name of their own takes only the segments merged into it.
   */
  inferredTemplate: Schema.Boolean,
  /**
   * For a template: the raw path segments under it and how many assets each has, by
   * segment. What a split names. Empty for any other node.
   */
  members: Schema.Array(
    Schema.Struct({ segment: Schema.String, assets: Schema.Int }),
  ),
  /** Assets that hang on this node. */
  assets: Schema.Int,
  /** Observations recorded on this node. */
  observations: Schema.Int,
  /** Assets on this node or below it. */
  assetsBelow: Schema.Int,
  /** Observations recorded on this node or below it. */
  observationsBelow: Schema.Int,
});
export type SurfaceNodeView = typeof SurfaceNodeView.Type;

/**
 * One node of the surface tree **as one goal sees it** (surface tree ST2): what the API
 * structure in a planner's briefing and the goal agent's `read_surface` are made of. The
 * counts are the goal's own — a target's other goals are not in them — and of observations
 * that still count (a dismissed one does not).
 */
export const SurfaceStructureNode = Schema.Struct({
  /** The node's canonical path: what a read tool and an intent's `nodes` take. */
  path: Schema.String,
  /** How many nodes are above it: 0 for a host. */
  depth: Schema.Int,
  level: SurfaceLevel,
  /** The goal's observations recorded on this node itself. */
  observations: Schema.Int,
  /** The goal's observations recorded on this node or on any node below it. */
  observationsBelow: Schema.Int,
  /**
   * The goal's observations recorded on a node strictly below this one, each once: what a
   * collapsed level's line counts. Not `observationsBelow - observations` — an observation
   * recorded on this node **and** on one under it is in all three.
   */
  observationsUnder: Schema.Int,
  /**
   * The goal's untested dimensions about this node itself (fun, R1-n1): a member noticed on
   * a `used` entry has no observation on it and may still have questions.
   */
  questions: Schema.Int,
  /** Of {@link questions}, those not yet answered with evidence (fun fix 1, n2). */
  openQuestions: Schema.Int,
  /** The goal's intents that name this node and are not finished. */
  intents: Schema.Int,
  /**
   * The goal's unfinished intents that name this node or any node below it, each once.
   * Not printed: it is how a listing that stops knows which nodes lead to an intent's,
   * also when `depth` left the intent's own node out of it.
   */
  intentsBelow: Schema.Int,
});
export type SurfaceStructureNode = typeof SurfaceStructureNode.Type;

/**
 * What the Surface graph page counts on one node (round graphids): the same three numbers for
 * one goal and for the whole target. The page's alone — no agent reads it.
 *
 * Each comes twice: on the node itself, and on it or anything below it (`…Below`), each
 * record once.
 */
export const SurfaceNodeCounts = Schema.Struct({
  path: Schema.String,
  /**
   * The positives whose main place is this node: where the worker placed the claim. One with
   * no placement counts on the lowest node above everything it tested. A dismissed one does
   * not count; one whose check has not decided yet does.
   */
  positives: Schema.Int,
  positivesBelow: Schema.Int,
  /** The questions about this node that no observation has answered with evidence. */
  openQuestions: Schema.Int,
  openQuestionsBelow: Schema.Int,
  /** The unfinished intents that name this node. */
  intents: Schema.Int,
  intentsBelow: Schema.Int,
});
export type SurfaceNodeCounts = typeof SurfaceNodeCounts.Type;

/** The counts of a whole tree, and the positives that no one node holds. */
export const SurfaceCounts = {
  /** Every node, in tree order. */
  counts: Schema.Array(SurfaceNodeCounts),
  /**
   * The positives on no row: they have no placement, and tested nothing or things with no
   * node in common. The page says how many there are.
   */
  unplacedPositives: Schema.Int,
};

/**
 * A target's surface tree: every node, parents before their children, siblings by path, and
 * what the page counts on each over all goals.
 */
export const SurfaceTreeView = Schema.Struct({
  nodes: Schema.Array(SurfaceNodeView),
  ...SurfaceCounts,
});
export type SurfaceTreeView = typeof SurfaceTreeView.Type;

/**
 * What a merge or a split answers: the paths it made — the template of a merge, the literal
 * nodes of a split, in the order asked — and the whole tree as it now stands, because
 * either moves counts and paths well beyond the nodes it names.
 */
export const SurfaceChangeView = Schema.Struct({
  paths: Schema.Array(Schema.String),
  nodes: Schema.Array(SurfaceNodeView),
});
export type SurfaceChangeView = typeof SurfaceChangeView.Type;

/**
 * The operator merges REST path nodes into one template.
 *
 * `paths` are node paths of namespace nodes under one parent: literal segments, templates,
 * or both. They become one template node, and everything below them is merged under it. One
 * path is enough: a single literal segment becomes a template. `name` names the template
 * (`{name}`); left out, an existing template among them keeps its name, and a new one is
 * `{id}`.
 */
export const SurfaceMergeDraft = Schema.Struct({
  paths: Schema.Array(Schema.String),
  name: Schema.optionalKey(Schema.String),
});
export type SurfaceMergeDraft = typeof SurfaceMergeDraft.Type;

/**
 * The operator splits raw path segments out of a template.
 *
 * `path` is the template node's path; `segments` are raw segments under it
 * ({@link SurfaceNodeView.members}). Each becomes a literal node of its own beside the
 * template, with the assets and observations that were recorded under that segment, and
 * stays literal for whatever is recorded later.
 */
export const SurfaceSplitDraft = Schema.Struct({
  path: Schema.String,
  segments: Schema.Array(Schema.String),
});
export type SurfaceSplitDraft = typeof SurfaceSplitDraft.Type;

/**
 * The live feed's headlines for a merge and a split. The browser reads the tree again when it
 * sees one: either changes paths all over it.
 */
export const SURFACE_MERGED_HEADLINE = "Surface nodes merged";
export const SURFACE_SPLIT_HEADLINE = "Surface template split";

/** No node of the target has this path. `nearest` names the closest ones that exist. */
export class SurfacePathUnknown extends Schema.TaggedError<SurfacePathUnknown>()(
  "SurfacePathUnknown",
  {
    path: Schema.String,
    nearest: Schema.Array(Schema.String),
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** A merge or split the tree cannot do as asked; `detail` says why and what would work. */
export class SurfaceChangeRefused extends Schema.TaggedError<SurfaceChangeRefused>()(
  "SurfaceChangeRefused",
  { detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}
