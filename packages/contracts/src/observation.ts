/**
 * The observation domain contract (DECISIONS.md §4 "observations are scoped evidence",
 * §15 "lifecycle semantics", §21 "multi-case observations").
 *
 * An observation is scoped evidence, never an intent-wide verdict. It speaks to exactly
 * one narrow `testedClaim` and carries one `outcome` relative to that claim alone: a
 * timeout or broken test is `inconclusive`, never `negative`, and successful execution
 * is not itself a positive result.
 *
 * **One claim, several cases.** A real test of one claim usually needs more than one
 * identity, endpoint or ordering — "the owner reads it, a second tenant does not" is one
 * claim and two cases. So `cases` is a non-empty list of {@link ObservationTestCase},
 * each with its own actors, relationships, ordered actions, window and bounds. What was
 * *seen* lives on the action that produced it, so an endpoint, a method, an actor and a
 * response can never drift apart into separate prose fields.
 *
 * What stays at the top level is what genuinely spans the cases: the claim, the outcome,
 * the worker's interpretation, overall limitations and untested dimensions. There is
 * deliberately no top-level `observedBehavior` or `evidenceRefs` duplicating the
 * actions' own.
 *
 * Two encodings of one model live here. The domain schemas are camelCase, which is what
 * the rest of the codebase works in. The `*Wire` schemas are the *same* fields and the
 * *same* checks with snake_case encoded keys, which is the shape tools and JSON payloads
 * use. They are derived with `Schema.encodeKeys`, not written twice, so the advertised
 * JSON Schema and the decoder cannot drift apart (DECISIONS.md §2 "one canonical wire
 * schema").
 *
 * Browser-safe: Effect Schema only, no server, Bun, Node or persistence imports.
 */
import { Schema } from "effect";
import {
  INCONCLUSIVE_REASON_PARAMETER,
  InconclusiveReason,
} from "./inconclusiveReason";
import {
  OBSERVATION_CONNECTIONS_DESCRIPTION,
  ObservationConnectionInput,
  RecordedConnection,
} from "./executionContext";
import { nullableWord, optionalNone, optionalNoneWord } from "./none";
import {
  ASSET_MEMBERS_DESCRIPTION,
  ASSET_OPERATION_DESCRIPTION,
  TRAVERSAL_URL_RULE,
  AssetOperationInput,
} from "./surface";
import {
  CitedRequest,
  CitedRequestWire,
  MAX_CITED_REQUESTS,
  ObservationTriage,
  StoredCitedRequest,
  TriageCause,
} from "./triage";

/**
 * Outcome relative to the recorded `testedClaim` only: whether that claim held, never
 * whether a weakness was found (fup, F-E5). An observation that answers its intent records
 * the intent's own claim, in the intent's direction, so a property the test refuted is a
 * `negative` of that property, not a `positive` of the weakness that refuted it.
 *
 * - `positive` — the observation supports that narrow claim under the recorded cases.
 * - `negative` — the test did not support it under those cases. Never an unbounded
 *   absence claim; "not reproduced here", not "not vulnerable".
 * - `inconclusive` — the test cannot decide the claim. Technical failures, timeouts and
 *   harness errors land here.
 */
export const ObservationOutcome = Schema.Literals([
  "positive",
  "negative",
  "inconclusive",
]).annotate({
  description:
    "Whether tested_claim held under your cases: positive it held, negative it did not, inconclusive the test could not decide. Never whether you found a weakness.",
});
export type ObservationOutcome = typeof ObservationOutcome.Type;

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are rejected, not stored. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/** A string a reader needs in order to interpret the record at all. */
const required = (description: string) =>
  Schema.NonEmptyString.annotate({ description });

const stringList = (description: string) =>
  Schema.Array(Schema.String).annotate({ description });

/**
 * One identity a case acted as.
 *
 * `account` is `null` for an unauthenticated actor, and `role` is `null` when the role
 * is unknown or does not apply. Both are deliberately nullable rather than defaulted to
 * an empty string: "signed in as nobody" and "we did not record who" are different
 * facts, and a briefing has to be able to say which. `account` names the account; the
 * session it sent with is in the cited requests, where a worker may quote it in full
 * (engagement credentials are made for the audit: operator, 2026-12-15).
 */
export const ObservationActor = Schema.Struct({
  /** Referenced by this case's actions. Unique within the case. */
  id: required("Short id for this actor, referenced by this case's actions."),
  // z.ai sends null as the word "null"; read back as null (operator, 2026-11-27).
  account: nullableWord(Schema.String, {
    description: "Account this actor acted as, or null when unauthenticated.",
  }),
  role: nullableWord(Schema.String, {
    description:
      "Role or privilege level, or null when unknown or not applicable.",
  }),
  /**
   * How this actor's client identified itself to the target. Label simulated
   * identities honestly; a spoofed header is not network-level address rotation.
   */
  clientIdentity: required(
    "How this actor's client identified itself. Label simulated identities honestly: a spoofed header is not address rotation.",
  ),
});
export type ObservationActor = typeof ObservationActor.Type;

/** The snake_case encoding of {@link ObservationActor}. */
export const ObservationActorWire = ObservationActor.pipe(
  Schema.encodeKeys({ clientIdentity: "client_identity" }),
);

/**
 * An ownership or tenancy fact the case depends on, as a plain triple.
 *
 * This is how "document-1 belongs to tenant-a" is recorded without introducing a graph
 * subsystem: three strings a reader can check, not entities the planner must resolve.
 */
export const ObservationRelationship = Schema.Struct({
  subject: required(
    "The owning or containing side, e.g. an account or tenant.",
  ),
  relation: required("How subject relates to object, e.g. owns or belongs-to."),
  object: required("The owned or contained side, e.g. a resource id."),
});
export type ObservationRelationship = typeof ObservationRelationship.Type;

/**
 * One step a case performed, by one actor against one endpoint.
 *
 * Actions are an ordered list, and the order is the order they were performed in. That
 * is the whole reason behavior is recorded here rather than once per observation: the
 * association between *who* acted, *where*, *how* and *what came back* survives.
 * Genuinely concurrent work is described as such in `description`, since a list cannot
 * express it.
 */
export const ObservationAction = Schema.Struct({
  /** Must match one of this case's `actors[].id`. */
  actorId: required("Which of this case's actors performed this step."),
  endpoint: required(
    "The endpoint, host or other addressable subject acted on.",
  ),
  method: required(
    "Method or technique applied, e.g. POST or header rotation.",
  ),
  description: required(
    "What this step did. If requests overlapped in time, say so here: the list order cannot express concurrency.",
  ),
  /** Requests this step rests on. 0 is legitimate for a step that sent none. */
  requestCount: Schema.Natural.annotate({
    description: "How many requests this step issued. Never negative.",
  }),
  /** What came back, free of interpretation. */
  observedBehavior: required(
    "What was actually seen for this step: status codes, counts, bodies. No interpretation.",
  ),
  evidenceRefs: stringList(
    "References to evidence for this step, held elsewhere.",
  ),
});
export type ObservationAction = typeof ObservationAction.Type;

/** The snake_case encoding of {@link ObservationAction}. */
export const ObservationActionWire = ObservationAction.pipe(
  Schema.encodeKeys({
    actorId: "actor_id",
    requestCount: "request_count",
    observedBehavior: "observed_behavior",
    evidenceRefs: "evidence_refs",
  }),
);

/**
 * The structural rules a case must satisfy, independent of how its keys are encoded.
 *
 * These are cross-field checks, which is why they live on the case rather than on its
 * members: an action naming an actor that the case never declared is only detectable
 * here. `Filter` is contravariant in its input (`effect/src/SchemaAST.ts:4078`), so one
 * set of checks declared against the structural shape applies to both the domain and
 * the wire schema, and the rules cannot be enforced on one encoding but not the other.
 */
interface TestCaseShape {
  readonly actors: ReadonlyArray<{ readonly id: string }>;
  readonly actions: ReadonlyArray<{ readonly actorId: string }>;
  readonly windowStart: number;
  readonly windowEnd: number;
}

const testCaseChecks = [
  Schema.makeFilter<TestCaseShape>(
    (value) => {
      const seen = new Set<string>();
      const duplicates = new Set<string>();
      for (const actor of value.actors) {
        if (seen.has(actor.id)) duplicates.add(actor.id);
        seen.add(actor.id);
      }
      if (duplicates.size > 0) {
        return {
          path: ["actors"],
          issue: `duplicate actor ids within this case: ${[...duplicates].join(", ")}`,
        };
      }
      return undefined;
    },
    { expected: "a case whose actor ids are unique" },
  ),
  Schema.makeFilter<TestCaseShape>(
    (value) => {
      const declared = new Set(value.actors.map((actor) => actor.id));
      const dangling = value.actions
        .map((action, index) => [index, action.actorId] as const)
        .filter(([, actorId]) => !declared.has(actorId));
      if (dangling.length > 0) {
        return dangling.map(([index, actorId]) => ({
          path: ["actions", index, "actorId"],
          issue: `no actor with id "${actorId}" is declared in this case`,
        }));
      }
      return undefined;
    },
    { expected: "a case whose actions reference declared actors" },
  ),
  Schema.makeFilter<TestCaseShape>(
    (value) =>
      value.windowEnd >= value.windowStart
        ? undefined
        : {
            path: ["windowEnd"],
            issue: "the observation window must not end before it starts",
          },
    { expected: "a case whose window ends at or after it starts" },
  ),
] as const;

/**
 * One case under the observation's single tested claim.
 *
 * A case is self-contained: the identities it used, the ownership facts it relied on,
 * the ordered steps it performed, the configuration it ran against, the window it
 * occupied, and what it could not reach. Two cases can disagree, and both are kept.
 */
const testCaseFields = {
  /** Unique within this observation, so a briefing can refer to one case. */
  id: required("Short id for this case, unique within this observation."),
  purpose: required(
    "What this specific case tests about the claim, and why it is separate.",
  ),
  actors: Schema.Array(ObservationActor).annotate({
    description:
      "The identities this case acted as. Every action must name one of them.",
  }),
  relationships: Schema.Array(ObservationRelationship).annotate({
    description:
      "Ownership or tenancy facts this case relies on, as subject/relation/object triples.",
  }),
  actions: Schema.NonEmptyArray(ObservationAction).annotate({
    description:
      "The steps performed, in the order performed. At least one is required.",
  }),
  configuration: required(
    "Relevant configuration of the subject or of the test for this case.",
  ),
  windowStart: EpochMillis,
  windowEnd: EpochMillis,
  testBounds: required(
    "What bounded this case: budgets, durations, scope limits you worked within.",
  ),
  limitations: stringList("Known limitations of this case specifically."),
};

export const ObservationTestCase = Schema.Struct(testCaseFields).check(
  ...testCaseChecks,
);
export type ObservationTestCase = typeof ObservationTestCase.Type;

/**
 * The snake_case encoding of {@link ObservationTestCase}.
 *
 * Same fields, same checks; only the two nested member schemas are substituted for
 * their wire encodings, because `Schema.encodeKeys` renames one struct's own keys and
 * does not recurse.
 */
export const ObservationTestCaseWire = Schema.Struct({
  ...testCaseFields,
  actors: Schema.Array(ObservationActorWire),
  actions: Schema.NonEmptyArray(ObservationActionWire),
})
  .check(...testCaseChecks)
  .pipe(
    Schema.encodeKeys({
      testBounds: "test_bounds",
      windowStart: "window_start",
      windowEnd: "window_end",
    }),
  );

/** Cross-case rule: a briefing must be able to name one case unambiguously. */
const uniqueCaseIds = Schema.makeFilter<{
  readonly cases: ReadonlyArray<{ readonly id: string }>;
}>(
  (value) => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const testCase of value.cases) {
      if (seen.has(testCase.id)) duplicates.add(testCase.id);
      seen.add(testCase.id);
    }
    return duplicates.size > 0
      ? {
          path: ["cases"],
          issue: `duplicate case ids: ${[...duplicates].join(", ")}`,
        }
      : undefined;
  },
  { expected: "an observation whose case ids are unique" },
);

/**
 * How an observation relates to one asset (goal port G1): `tested` — the request its tested
 * claim is about; `used` — a supporting call the test needed (a login, a token, a setup
 * step). Not a role: who called the endpoint is on the case's actors.
 */
export const ObservationAssetRelation = Schema.Literals([
  "tested",
  "used",
]).annotate({
  description:
    "tested: the request your tested_claim is about. used: a supporting call the test needed (login, token, setup).",
});
export type ObservationAssetRelation = typeof ObservationAssetRelation.Type;

/**
 * One asset a worker links an observation to (goal port G1): an endpoint (with its method)
 * or a host (no method), by URL, reduced with `assetIdentityOf` exactly as `record_asset`
 * reduces it, so a link and a discovery of the same thing land on one asset row.
 *
 * `method` absent or null means a host. Its own schema rather than `RecordAssetInput`'s
 * fields with a `kind`: the method alone says which, and a link has no note.
 */
export const ObservationAssetInput = Schema.Struct({
  url: Schema.NonEmptyString.annotate({
    description: `The asset as an absolute URL, as you called it, for example http://127.0.0.1:8080/api/cart. Query and fragment are not part of its identity. ${TRAVERSAL_URL_RULE}`,
  }),
  method: Schema.optionalKey(
    nullableWord(Schema.NonEmptyString, {
      description:
        "The HTTP method, for an endpoint. Leave it out (or null) to link the whole host.",
    }),
  ),
  relation: ObservationAssetRelation,
  /**
   * The operation that request carried, when the URL does not show it (surface tree ST1).
   * Absent and null both mean none. One per entry: an endpoint that carried two operations
   * in one observation is listed twice, once with each.
   */
  operation: optionalNone(AssetOperationInput, {
    description: ASSET_OPERATION_DESCRIPTION,
  }),
  /**
   * What the request carried that the observation is about, by name (encv): each a member
   * node of the surface tree ({@link memberKeyOf}). Absent, null and empty all mean none.
   */
  members: optionalNone(Schema.Array(Schema.String), {
    description: ASSET_MEMBERS_DESCRIPTION,
  }),
});
export type ObservationAssetInput = typeof ObservationAssetInput.Type;

/**
 * One untested dimension as a worker records it (encv): its sentence, or its sentence with
 * the node it is about — a member this observation's assets name (`cookie: session`), or
 * any node's path. A question about a node is listed with it, and a worker recording one
 * about a member is shown the questions already on that member and on members of the same
 * name.
 */
export const UntestedDimensionInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    question: Schema.String.annotate({
      description: "The dimension no case covered, as one question.",
    }),
    about: Schema.String.annotate({
      description:
        "The node it is about: a member this observation's assets name, spelled as there (cookie: session, query: state), or a node's path.",
    }),
  }),
]);
export type UntestedDimensionInput = typeof UntestedDimensionInput.Type;

/** A recorded dimension's sentence, whichever form it was sent in. */
export const dimensionText = (dimension: UntestedDimensionInput): string =>
  typeof dimension === "string" ? dimension : dimension.question;

/** What a recorded dimension is about, or undefined for a plain sentence. */
export const dimensionAbout = (
  dimension: UntestedDimensionInput,
): string | undefined =>
  typeof dimension === "string" ? undefined : dimension.about;

/**
 * One asset an observation is linked to, as a stored observation carries it (goal port G1).
 * `identity` is the asset's canonical identity (`METHOD scheme//host:port/path`, or
 * `host:port`), the same string `list_assets` prints.
 */
export const ObservationAssetLink = Schema.Struct({
  assetId: Schema.String,
  kind: Schema.Literals(["host", "endpoint"]),
  identity: Schema.String,
  relation: ObservationAssetRelation,
});
export type ObservationAssetLink = typeof ObservationAssetLink.Type;

/**
 * The most code points a {@link ResultLine} may hold (thin briefing 1): under 200.
 *
 * Code points, not UTF-16 units, so the count is the one SQLite's `length()` gives the
 * column's `CHECK` (migration `0022`): 199 emoji are 398 UTF-16 units and are accepted by
 * both.
 */
export const RESULT_LINE_MAX_CODE_POINTS = 199;

/**
 * Whether a text holds a C0 control character, DEL or a C1 control (U+0080–U+009F, NEL among
 * them): a result line is one line of plain text. Compared by code unit, not by a regex, so no
 * control character is spelled in source.
 */
const hasControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};

/** A Unicode line or paragraph separator (U+2028, U+2029), which a reader may break a line at. */
const LINE_SEPARATOR = /[\p{Zl}\p{Zp}]/u;

/** A character that shows: neither whitespace nor an invisible format character (\p{Cf}). */
const VISIBLE_CHARACTER = /[^\s\p{Cf}]/u;

/**
 * What an observation observed, in its tested claim's terms, in the worker's own words, on
 * one line (thin briefing 1, decision D4).
 *
 * It is the content of the observation's line in the planner's and goal agent's briefing,
 * which names every observation once and prints no bodies. One line by construction: a line
 * break (or any other control character) is refused, so a result line can never start a
 * heading or a second line of its own in a briefing. Blank is refused too, because a line
 * that says nothing is worse than the tested claim the briefing falls back to.
 *
 * Refused (thin briefing fix 1, L1): C0 and C1 controls and DEL, the Unicode line and
 * paragraph separators, and a value with no visible character (whitespace and format
 * characters such as a zero-width space only). Migration `0022`'s `CHECK` is looser — blank,
 * length, LF and CR only — and stays so: this schema is what gates every new write.
 */
export const ResultLine = Schema.String.check(
  Schema.makeFilter<string>(
    (value) => {
      if (!VISIBLE_CHARACTER.test(value))
        return "a result line must not be blank";
      if (hasControlCharacter(value) || LINE_SEPARATOR.test(value)) {
        return "a result line is one line: no line breaks, line separators, tabs or other control characters";
      }
      const codePoints = [...value].length;
      return codePoints <= RESULT_LINE_MAX_CODE_POINTS
        ? undefined
        : `a result line holds at most ${String(RESULT_LINE_MAX_CODE_POINTS)} characters; this one has ${String(codePoints)}`;
    },
    {
      expected: `one non-blank line of at most ${String(RESULT_LINE_MAX_CODE_POINTS)} characters`,
    },
  ),
);
export type ResultLine = typeof ResultLine.Type;

/**
 * What `node` says of itself (round ptree, operator 2026-12-21; the rule's wording revised
 * after measurement 1, 2026-12-22): the placement rule and the spelling. The examples are in
 * {@link OBSERVATION_PLACEMENT_GUIDE}, which the first `record_observation` of a worker
 * session answers with (placement guide round, operator 2026-12-22).
 */
export const OBSERVATION_NODE_DESCRIPTION = [
  "The node your claim is about: the lowest node that still covers everything your claim says. Only a node on the path of a URL you list here is accepted: its host, a namespace on the way down, its operation, or a member its entry names. Required whenever you list assets. Spell it as the surface tree prints a node, <host> being the host and port (127.0.0.1:8080): <host>, <host>/path, METHOD <host>/path, or a member as its parent's path then <kind>: <name>.",
  "The first record_observation of your session returns a guide to placement before anything is recorded.",
].join("\n");

/**
 * Where a claim sits on the surface tree, for every API type the tree models (placement
 * guide round, operator 2026-12-22). The first `record_observation` of a worker session
 * records nothing and answers with this (`mcp/placementGuide.ts`); every later call goes
 * through. It replaces measurement 2's `placing-observations` skill, whose body it starts
 * from: Pi read that skill every time and Claude Code never opened it, so the tool now
 * hands it over itself.
 *
 * Its examples are deliberately none of the measurement lab's behaviours (a header check on
 * a path prefix, a reflected search parameter, auth on every mutation, a session on a
 * method family, a key on one gRPC service, a PIN on one MCP tool family), so a
 * measurement of it measures the rule and not copying.
 */
export const OBSERVATION_PLACEMENT_GUIDE = `# Placing an observation

Every record_observation that lists assets names a node: the place on the surface tree its claim is about. Later workers and the operator read observations by node, so a claim on the wrong node is missed by whoever looks where it belongs.

## The rule

- Place a claim on the lowest node that still covers everything the claim says. If it holds for every route under a path, that path's namespace. If it holds for one operation, that operation. If it is about one parameter, that parameter's member.
- One property per observation. Two properties of one request (say, an open redirect and a missing security header) are two observations, each on its own node.
- A claim that contrasts members ("X does it, Y doesn't") is two observations, one per side, each on its own lowest node. Not one observation on the parent that holds both.
- Only a node on the path of a URL you list is accepted: the host, a namespace on the way down, the operation, or a member the entry names. A refusal lists the nodes the call takes.
- What the request reached behind that node takes no node. It goes in connections of the same call: a file_server when a file of the host came back, an internal_service when another service answered.

## Spelling a node

<host> is host and port, e.g. 127.0.0.1:8080.
- host: <host>
- REST namespace: <host>/v1/orders. A number, a UUID, a ULID or 16+ hex digits is {id}. Any other id stays as you sent it until the ids beside it are merged; the path you sent keeps working after that.
- REST operation: GET <host>/v1/orders/{id}
- GraphQL, JSON-RPC, MCP: POST <host>/graphql (the endpoint), then graphql:Query, graphql:Query.invoices
- gRPC: <host> grpc:/pkg.Service/Method, or under a gateway prefix <host>/prefix grpc:/pkg.Service/Method
- member: its parent's node, then <kind>: <name>

## Where members hang

- A cookie or a header hangs under the host: <host> cookie: theme, <host> header: x-tenant.
- A query, body or path parameter hangs under the operation: GET <host>/login query: redirect, POST <host>/graphql graphql:Query.invoices body: userId.
- A member is a node only when the asset entry names it in members.

## Declared operations

A GraphQL type or field, a JSON-RPC namespace or method, a gRPC service or method and an MCP tool exist on the tree only when the asset entry names its operation: operation: { protocol, key }. Without it the endpoint is just POST <host>/graphql, and nothing below it can be named.

## Worked examples

REST
- Files under /files are served with the uploader's Content-Type, so an uploaded HTML file renders as a page → <host>/files. It holds for the whole branch.
- DELETE /v1/orders/{id} deletes an order of another account → DELETE <host>/v1/orders/{id}. It is about that one operation, not the GET beside it.
- The redirect parameter of GET /login is followed to any outside host → GET <host>/login query: redirect, with members: ["query: redirect"] on the entry.
- The theme cookie is set without HttpOnly → <host> cookie: theme.

GraphQL — entry { url: "…/graphql", method: "POST", operation: { protocol: "graphql", key: "Query.invoices" }, members: ["body: userId"] }
- Every field of Query accepts first: 100000 and returns that many rows → POST <host>/graphql graphql:Query. The type, because it holds for all its fields.
- Query.invoices returns another account's invoices when userId is changed → POST <host>/graphql graphql:Query.invoices body: userId. One argument of one field.

JSON-RPC — entry { url: "…/rpc", method: "POST", operation: { protocol: "jsonrpc", key: "files.read" } }
- Every files.* method accepts a path with ../ and reads outside the upload folder → POST <host>/rpc jsonrpc:files. The dotted prefix is the namespace.
- users.delete deletes any user by id → POST <host>/rpc jsonrpc:users.delete.
- A contrast: files.* follow ../ and users.* reject it → two observations, a positive on POST <host>/rpc jsonrpc:files and a negative on POST <host>/rpc jsonrpc:users. Not one on POST <host>/rpc.

gRPC — the key is the method's path without a gateway prefix
- Native: StockService/Adjust accepts a negative quantity → <host> grpc:/acme.inventory.v1.StockService/Adjust; entry { url: "…/acme.inventory.v1.StockService/Adjust", method: "POST", operation: { protocol: "grpc", key: "/acme.inventory.v1.StockService/Adjust" } }.
- Under a gRPC-web gateway at /rpc-web: every StockService method returns stack traces in its error details → <host>/rpc-web grpc:/acme.inventory.v1.StockService; entry { url: "…/rpc-web/acme.inventory.v1.StockService/List", method: "POST", operation: { protocol: "grpc", key: "/acme.inventory.v1.StockService/List" } }.

MCP — entry { url: "…/mcp", method: "POST", operation: { protocol: "mcp", key: "tools/call read_file" } }
- The read_file tool reads any path on the server → POST <host>/mcp mcp:tools/call read_file. A claim about several tools is one observation per tool, each on its own tool node. This is MCP only, because MCP has no node above a tool: a claim about several methods of one gRPC service goes once on the service, and one about several fields of a GraphQL type or methods of a JSON-RPC namespace goes once on the type or namespace.

## The receipt, and moving

The result says placed on <node>: covers N endpoints, you tested M.
- N is every operation under that node that bit knows of; M is how many of them you tested.
- Covers 1 for a claim you wrote about a whole branch: it sits too low. Covers many for a claim about one operation or one parameter: it sits too high.
- Then call move_observation(observation_id, node) with the node the claim holds for. It changes only the node: the claim, the outcome and the evidence stay.`;

/**
 * What a worker submits.
 *
 * Provenance is deliberately absent: caller target, intent, attempt and session are
 * derived from the authenticated invocation context at the mutation boundary, never
 * from model assertions (DECISIONS.md §6 "session-scoped MCP credentials").
 */
const recordObservationInputFields = {
  /**
   * Caller-owned stable operation identity. An exact retry under the same ID returns
   * the original result; reuse with conflicting input is rejected.
   */
  operationId: required(
    "Stable ID for this record operation. An exact retry returns the original result; reusing it with different content is rejected.",
  ),
  /** The single narrow claim this observation speaks to. */
  testedClaim: required(
    "The single narrow claim this observation speaks to. When it answers your intent: the intent's own claim as the intent states it, in its direction (what a yes to its question asserts), never its opposite or the weakness you found.",
  ),
  outcome: ObservationOutcome,
  /**
   * Why the outcome is inconclusive (findings loop F1): required with an `inconclusive`
   * outcome, refused with any other. The rule is the observation's own — its one outcome —
   * and not a case's: cases carry no outcome. Absent, null and the word "null" all read as
   * absent (`optionalNoneWord`); the pairing is held by the store's write, which answers with a
   * sentence, not here (see `inconclusiveReason.ts`).
   */
  inconclusiveReason: optionalNoneWord(InconclusiveReason, {
    description: INCONCLUSIVE_REASON_PARAMETER,
  }),
  /**
   * What was observed, in the tested claim's terms (thin briefing 1). Required on every new
   * write; a stored observation from before it reads `null` ({@link Observation}).
   */
  resultLine: ResultLine.annotate({
    description:
      "What you observed, in the terms of tested_claim — one line, under 200 characters, no line breaks. Not your interpretation and not a conclusion about the goal.",
  }),
  /** The shared arrangement every case ran against. */
  setup: required(
    "The shared arrangement all cases below ran against: the system, accounts and state you started from.",
  ),
  cases: Schema.NonEmptyArray(ObservationTestCase).annotate({
    description:
      "The cases that together test the claim. At least one is required; use several when one claim needs more than one identity, endpoint or ordering.",
  }),
  /** The worker's reading across the cases, kept separate from what was seen. */
  interpretation: required(
    "Your reading across the cases, kept separate from what each action observed.",
  ),
  /** Limitations of the observation as a whole; per-case limits live on the case. */
  limitations: stringList(
    "Limitations of this observation as a whole. Per-case limits belong on the case.",
  ),
  /** Dimensions deliberately not covered, which remain open for follow-up work. */
  untestedDimensions: Schema.Array(UntestedDimensionInput).annotate({
    description:
      "Dimensions no case covered, left open for follow-up: each a sentence, or { question, about } for one about a node — a member your assets name (cookie: session) or a node's path.",
  }),
  /**
   * Addresses of earlier observations' untested dimensions that this observation
   * investigates. Explicit, never inferred: see {@link dimensionAddress}.
   *
   * This is submitted but is not a field of a stored {@link Observation}. It is a
   * *relationship* between two observations, so it is persisted as one — the same way
   * `operationId` is submitted and does not become part of the record it writes.
   */
  addressesDimensions: stringList(
    "Addresses of untested dimensions from earlier observations that this observation investigates, exactly as the briefing printed them (for example obs_000003_attempt-x#u1). Empty when this observation addresses none. Addresses are never guessed: an unknown one is refused.",
  ),
  /**
   * The endpoints and hosts this observation tested and the ones it needed (goal port G1),
   * linked in the same write. Optional while the links are measured: absent and empty both
   * mean none, and so does null. Like `addressesDimensions` it is a relationship, persisted as
   * `observation_assets` rows rather than as a field of the record.
   */
  // Null reads as absent too (optional nulls, 2026-11-27): see `optionalNone`.
  assets: optionalNone(Schema.Array(ObservationAssetInput), {
    description:
      "Every endpoint (url + method) or host (url, no method) this observation tested (relation 'tested') and every one the test needed, such as a login or token call (relation 'used'). One entry per asset and relation; not per case. An asset not yet recorded is recorded by this call. A URL that cannot be read refuses the whole call and nothing is recorded.",
  }),
  /**
   * The surface-tree node the claim is about (round ptree), by its canonical path: the
   * observation's **placement**, beside the asset links that stay the evidence of what was
   * called. Never filled in from the intent's nodes — a default would pull a claim that
   * holds for a parent down onto the child the intent named. The tool refuses a call that
   * lists assets without it; the store takes one without it (fixtures, links-free writes)
   * and then places the observation nowhere.
   */
  node: optionalNone(Schema.String, {
    description: OBSERVATION_NODE_DESCRIPTION,
  }),
  /**
   * What the observation reached through its assets, or did not (execution contexts): each
   * the evidence of one relationship, stored as `relationship_evidence` rows. Absent, null
   * and empty all mean none.
   */
  connections: optionalNone(Schema.Array(ObservationConnectionInput), {
    description: OBSERVATION_CONNECTIONS_DESCRIPTION,
  }),
};

/** What `requests` says of itself, on the tool. */
const REQUESTS_DESCRIPTION =
  "The stored proxy requests this observation rests on, by the id the proxy's MCP tools returned. A positive outcome must cite at least one, and a triager checks the claim against them before this call returns; other outcomes may cite. kind 'sent' for a request you sent in this attempt; 'referenced' for one that already existed, with why_not_replayed.";

/**
 * The requests an observation cites (findings loop F4), in the order given. Absent, null and
 * empty all mean none. A relationship, like `assets`: stored as `observation_requests` rows.
 */
const citedRequests = <S extends Schema.Top>(request: S) =>
  optionalNone(
    Schema.Array(request).check(Schema.isMaxLength(MAX_CITED_REQUESTS)),
    { description: REQUESTS_DESCRIPTION },
  );

export const RecordObservationInput = Schema.Struct({
  ...recordObservationInputFields,
  requests: citedRequests(CitedRequest),
}).check(uniqueCaseIds);
export type RecordObservationInput = typeof RecordObservationInput.Type;

/**
 * The canonical wire encoding of {@link RecordObservationInput}.
 *
 * This single schema is both the decoder for incoming tool arguments and the source of
 * the advertised JSON Schema, so an advertised field name is by construction the field
 * name the decoder accepts.
 */
export const RecordObservationInputWire = Schema.Struct({
  ...recordObservationInputFields,
  cases: Schema.NonEmptyArray(ObservationTestCaseWire),
  requests: citedRequests(CitedRequestWire),
})
  .check(uniqueCaseIds)
  .pipe(
    Schema.encodeKeys({
      operationId: "operation_id",
      testedClaim: "tested_claim",
      inconclusiveReason: "inconclusive_reason",
      resultLine: "result_line",
      untestedDimensions: "untested_dimensions",
      addressesDimensions: "addresses_dimensions",
    }),
  );

/** Server-derived provenance, bound to the authenticated caller. */
export const ObservationProvenance = Schema.Struct({
  targetId: Schema.String,
  intentId: Schema.String,
  attemptId: Schema.String,
  /** The harness session the authenticated credential was issued to. */
  harnessSessionId: Schema.String,
  workerId: Schema.String,
  recordedAt: EpochMillis,
});
export type ObservationProvenance = typeof ObservationProvenance.Type;

/** Fields every stored observation has, whatever format its evidence was recorded in. */
const observationCommonFields = {
  observationId: Schema.String,
  sequence: Schema.Int,
  testedClaim: Schema.String,
  outcome: ObservationOutcome,
  /**
   * Why an inconclusive outcome is inconclusive (findings loop F1). Absent for a positive
   * or negative observation, and for an inconclusive one recorded before migration `0031`:
   * no reason is invented for it.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  /**
   * What was observed, in the claim's terms, on one line (thin briefing 1). `null` for every
   * observation recorded before migration `0022` (there is no backfill) and for every
   * `summary`-format row, which predates it.
   */
  resultLine: Schema.NullOr(Schema.String),
  interpretation: Schema.String,
  limitations: Schema.Array(Schema.String),
  untestedDimensions: Schema.Array(Schema.String),
  provenance: ObservationProvenance,
  /**
   * The assets it was linked to when it was recorded (goal port G1), in the order the worker
   * sent them (goal port G2: the order is a flow's). A link stored before that order was kept
   * reads tested first, then by identity. Absent when it has none — every observation
   * recorded before the links existed, and any recorded without them. Written with the
   * observation, so as immutable.
   */
  assets: Schema.optionalKey(Schema.Array(ObservationAssetLink)),
  /**
   * The stored proxy requests it cites (findings loop F4), in the order given. Absent when
   * it cites none — every observation recorded before citations existed among them.
   */
  requests: Schema.optionalKey(Schema.Array(StoredCitedRequest)),
  /**
   * Where a positive's triage stands (findings loop F4): `valid`, or `pending` with why it
   * could not be checked. Absent for an observation that was never triaged — a negative or
   * inconclusive one, and a positive recorded before triage existed.
   */
  triage: Schema.optionalKey(ObservationTriage),
  /**
   * Its worker was refused (round workerfb1): this Negative or Inconclusive counts for
   * nothing. It stays readable, and nobody may take it for an answer. Never on a positive.
   */
  workerRefused: Schema.optionalKey(Schema.Literal(true)),
};

/**
 * The version of this contract. There is exactly one, and it has not been released.
 *
 * It is here so the number has a single home and a stated meaning, not so that a
 * consumer can branch on it: nothing has ever been published under a different value,
 * so no code should have a "version 1" path and a "version 2" path. The two record
 * formats below are both shapes of **this** version — they are a format distinction,
 * not a version history (see {@link ObservationRecordFormat}).
 *
 * Persistence migration ids are a separate, unrelated sequence. `0002` in the migration
 * chain is the second schema change made during development; it is not evidence that a
 * second contract version was ever published.
 */
export const OBSERVATION_CONTRACT_VERSION = 1;

/**
 * How an observation's evidence is laid out.
 *
 * - `caseBased` — `setup` plus one or more {@link ObservationTestCase}, each with its own
 *   actors, ownership facts and ordered actions. This is what everything writes, and the
 *   only format `RecordObservationInput` can express.
 * - `summary` — one flattened `conditions` struct and one prose `observedBehavior`,
 *   recorded during early development before cases existed. Read-only.
 *
 * Both are v1 observations of the same claim-scoped kind. They differ in how much of the
 * arrangement survived as structure rather than prose, which is why a reader is always
 * told which one they are looking at.
 */
export const ObservationRecordFormat = Schema.Literals([
  "caseBased",
  "summary",
]);
export type ObservationRecordFormat = typeof ObservationRecordFormat.Type;

/** The format every new write uses. Nothing can write {@link SummaryObservation}. */
export const OBSERVATION_WRITE_FORMAT =
  "caseBased" as const satisfies ObservationRecordFormat;

/** An observation whose evidence is laid out as cases. The format new writes use. */
export const CaseBasedObservation = Schema.Struct({
  _tag: Schema.tag("caseBased"),
  ...observationCommonFields,
  setup: Schema.String,
  cases: Schema.NonEmptyArray(ObservationTestCase),
});
export type CaseBasedObservation = typeof CaseBasedObservation.Type;

/**
 * The flattened conditions a summary-format observation carries.
 *
 * Read-only. Nothing writes this shape, and it is not reachable from
 * {@link RecordObservationInput}.
 */
export const SummaryObservationConditions = Schema.Struct({
  endpoint: Schema.String,
  account: Schema.String,
  clientIdentity: Schema.String,
  method: Schema.String,
  configuration: Schema.String,
  windowStart: EpochMillis,
  windowEnd: EpochMillis,
  requestCount: Schema.Int,
});
export type SummaryObservationConditions =
  typeof SummaryObservationConditions.Type;

/**
 * An observation recorded as one summary rather than as cases, preserved verbatim.
 *
 * **Why this is a separate member of the union rather than a conversion.** The stored
 * `conditions` of real rows describe several identities in one prose string — one row
 * records an identity "held at claim1-fixed through refusal, then changed to
 * claim1-rotated", and its `requestCount` is a single total across all of that.
 * Splitting that into actors, ordered actions and per-action counts would mean
 * inventing an allocation nobody observed. So these rows keep their original fields,
 * are labelled as summary-format wherever they are rendered, and sit alongside
 * case-based ones instead of being silently rewritten (DECISIONS.md §21 "summary-format
 * observations keep their shape").
 */
export const SummaryObservation = Schema.Struct({
  _tag: Schema.tag("summary"),
  ...observationCommonFields,
  conditions: SummaryObservationConditions,
  observedBehavior: Schema.String,
  evidenceRefs: Schema.Array(Schema.String),
});
export type SummaryObservation = typeof SummaryObservation.Type;

/**
 * A stored observation, in whichever format it was recorded.
 *
 * Consumers discriminate on `_tag`, which is the {@link ObservationRecordFormat}. There
 * is no accessor that papers over the difference, because every such accessor would
 * have to make something up for one of the two formats.
 */
export const Observation = Schema.Union([
  CaseBasedObservation,
  SummaryObservation,
]);
export type Observation = typeof Observation.Type;

/**
 * One asset `record_observation` linked (goal port G1), as the worker is told: which row it
 * landed on, whether this call recorded the asset, and whether the scope covers it.
 */
export const LinkedAssetResult = Schema.Struct({
  assetId: Schema.String,
  kind: Schema.Literals(["host", "endpoint"]),
  identity: Schema.String,
  relation: ObservationAssetRelation,
  /** True when the asset was not recorded before and this call recorded it. */
  created: Schema.Boolean,
  scopeState: Schema.Literals(["in", "out"]),
});
export type LinkedAssetResult = typeof LinkedAssetResult.Type;

/** What `record_observation` returns to the worker. */
export const RecordObservationResult = Schema.Struct({
  observationId: Schema.String,
  sequence: Schema.Int,
  /** True when this call replayed an existing receipt rather than writing anew. */
  replayed: Schema.Boolean,
  provenance: ObservationProvenance,
  /**
   * The assets linked (goal port G1), in the order first sent, duplicates collapsed. Absent
   * on a call that sent none, and on a receipt written before links existed.
   */
  assets: Schema.optionalKey(Schema.Array(LinkedAssetResult)),
  /**
   * Where it was placed (round ptree), in one line: the node, what it covers and how much of
   * that this call tested, and how to move it ({@link placementLine}). Absent on a call that
   * named no node, and on a receipt written before placements existed.
   */
  placed: Schema.optionalKey(Schema.String),
  /**
   * What each connection was recorded on, in the order sent (execution contexts): the ids to
   * name next time. Absent on a call that sent none.
   */
  connections: Schema.optionalKey(Schema.Array(RecordedConnection)),
  /**
   * Of a positive's connections, those that no longer fitted when its check ended: each a
   * line saying which, and why. The observation is recorded without them. Absent when there
   * is none; before a check such a connection refuses the call.
   */
  connectionsLeftOut: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * On a finding intent, for a positive that reached something: how its report says so
   * ({@link FINDING_REACHED_GUIDANCE}). Absent otherwise.
   */
  inYourReport: Schema.optionalKey(Schema.String),
  /**
   * Of a positive's untested dimensions, those whose `about` named no node (round
   * graphids): each a line saying which, and why. The question is recorded without a node.
   * Absent when there is none; for any other outcome such an `about` refuses the call.
   */
  unplacedQuestions: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * What the triager made of a positive (findings loop F4): `valid`, or `pending` with the
   * cause when it could not be checked. Absent for any other outcome. A dismissal is never
   * here: it fails the call.
   */
  triage: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["valid", "pending"]),
      cause: Schema.optionalKey(TriageCause),
      /** What it means for the worker, in a sentence. */
      detail: Schema.String,
    }),
  ),
});
export type RecordObservationResult = typeof RecordObservationResult.Type;

/** The snake_case encoding of {@link RecordObservationResult}, for tool output. */
export const RecordObservationResultWire = Schema.Struct({
  ...RecordObservationResult.fields,
  assets: Schema.optionalKey(
    Schema.Array(
      LinkedAssetResult.pipe(
        Schema.encodeKeys({ assetId: "asset_id", scopeState: "scope_state" }),
      ),
    ),
  ),
  provenance: ObservationProvenance.pipe(
    Schema.encodeKeys({
      targetId: "target_id",
      intentId: "intent_id",
      attemptId: "attempt_id",
      harnessSessionId: "harness_session_id",
      workerId: "worker_id",
      recordedAt: "recorded_at",
    }),
  ),
}).pipe(
  Schema.encodeKeys({
    observationId: "observation_id",
    connectionsLeftOut: "connections_left_out",
    inYourReport: "in_your_report",
    unplacedQuestions: "unplaced_questions",
  }),
);

/**
 * The separator between an observation id and the index of one of its untested
 * dimensions.
 *
 * `#` cannot occur in an observation id — they are built as
 * `obs_<zero-padded sequence>_<attempt id>` — so an address splits unambiguously, and a
 * reader can see which observation a question came from without consulting anything.
 */
export const DIMENSION_ADDRESS_SEPARATOR = "#u";

/**
 * The stable address of one untested dimension.
 *
 * **Why an index is sound here.** `untestedDimensions` is written once, inside the same
 * transaction as the observation row, and nothing in this codebase updates an
 * observation afterwards: there is no `UPDATE observations` statement and no path that
 * rewrites the list. So position `n` of observation `o` names the same recorded
 * sentence for as long as that row exists, which is what an address has to guarantee.
 * The alternative — hashing the text — would make two identically worded dimensions one
 * address and would silently change identity if the wording were ever corrected.
 *
 * The address is *not* the question's identity across rewording or merging. There is no
 * rewording or merging; if either is ever introduced it needs its own identity scheme
 * rather than this one stretched to cover it.
 */
export const dimensionAddress = (
  observationId: string,
  index: number,
): string => `${observationId}${DIMENSION_ADDRESS_SEPARATOR}${String(index)}`;

/**
 * Parses an address back into the row and position it names, or `undefined`.
 *
 * Deliberately strict: the index must be a canonical non-negative integer, so
 * `obs_1#u01` and `obs_1#u1` cannot both address the same dimension under two spellings.
 * Nothing here checks that the observation or the position *exists* — that is a
 * database question, answered at the write boundary against the caller's own intent.
 */
export const parseDimensionAddress = (
  address: string,
): { readonly observationId: string; readonly index: number } | undefined => {
  const separator = address.lastIndexOf(DIMENSION_ADDRESS_SEPARATOR);
  if (separator <= 0) return undefined;
  const observationId = address.slice(0, separator);
  const indexText = address.slice(
    separator + DIMENSION_ADDRESS_SEPARATOR.length,
  );
  if (!/^(0|[1-9][0-9]*)$/.test(indexText)) return undefined;
  const index = Number(indexText);
  return Number.isSafeInteger(index) ? { observationId, index } : undefined;
};

/**
 * One recorded untested dimension, with its address.
 *
 * Derived from a stored observation rather than stored separately, so an address can
 * never name a dimension the row does not hold.
 */
export const dimensionsOf = (observation: {
  readonly observationId: string;
  readonly untestedDimensions: readonly string[];
}): ReadonlyArray<{ readonly address: string; readonly dimension: string }> =>
  observation.untestedDimensions.map((dimension, index) => ({
    address: dimensionAddress(observation.observationId, index),
    dimension,
  }));

/* ── Placement (round ptree) ─────────────────────────────────────────────────── */

/** "1 endpoint", "3 endpoints". */
const endpoints = (count: number): string =>
  `${String(count)} endpoint${count === 1 ? "" : "s"}`;

/**
 * The receipt's line (round ptree): where an observation was placed, the operations under
 * that node, how many of them its tested links reached, and how to move it.
 */
export const placementLine = (input: {
  readonly path: string;
  readonly covers: number;
  readonly tested: number;
  readonly observationId: string;
}): string =>
  `placed on ${input.path}: covers ${endpoints(input.covers)}, you tested ${String(input.tested)}. If that is not the level your claim holds for, move it with move_observation(observation_id: "${input.observationId}", node: <the node it holds for>).`;

/** The nodes a refusal of a placement lists, one per line. */
const acceptedList = (accepted: readonly string[]): string =>
  accepted.length === 0
    ? "none: list the urls the claim is about in assets"
    : accepted.map((path) => `\n- ${path}`).join("");

/** `record_observation` listed assets and named no node (round ptree). */
export const missingNodeRefusal = (accepted: readonly string[]): string =>
  `record_observation lists assets, so it needs node: the node of the surface tree your claim is about, the lowest one that still covers everything it says. Nothing was recorded. For this call it is one of:${acceptedList(accepted)}\nSend the observation again under the same operation_id with node set.`;

/**
 * A node that is not on the path of a url the observation lists (round ptree): what the
 * refusal says, with the nodes this call or this observation takes.
 */
export const misplacedNodeRefusal = (input: {
  readonly node: string;
  readonly accepted: readonly string[];
  /** What did not happen: "Nothing was recorded" or "Nothing was moved". */
  readonly consequence: string;
  /** How to send it again. */
  readonly again: string;
}): string =>
  `node '${input.node}' is not on the path of a url this observation lists. ${input.consequence}. It takes the host, a namespace on the way down, the operation, or a member an entry names, of a url in its assets:${acceptedList(input.accepted)}\n${input.again}`;

/** What `move_observation` takes (round ptree). */
export const MoveObservationInputWire = Schema.Struct({
  observation_id: Schema.NonEmptyString.annotate({
    description:
      "The observation to move, by the observation_id record_observation returned.",
  }),
  node: Schema.NonEmptyString.annotate({
    description:
      "The node it now sits on, spelled as for record_observation's node: the lowest node that still covers everything the claim says, on the path of a url the observation lists.",
  }),
});
export type MoveObservationInputWire = typeof MoveObservationInputWire.Type;

/** What `move_observation` answers (round ptree). */
export const MoveObservationResult = Schema.Struct({
  observationId: Schema.String,
  /** The node it was on, or null when it was on none. */
  from: Schema.NullOr(Schema.String),
  to: Schema.String,
  /** The same line `record_observation`'s receipt carries ({@link placementLine}). */
  placed: Schema.String,
});
export type MoveObservationResult = typeof MoveObservationResult.Type;

export const MoveObservationResultWire = MoveObservationResult.pipe(
  Schema.encodeKeys({ observationId: "observation_id" }),
);
